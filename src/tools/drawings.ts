import { OnshapeError } from '../errors';
import { asBool, asNumber, asString } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import type { Extent, Point2 } from '../drawing-layout';
import { clickElement, findTab, js, OPEN_EDITOR, openEditor, openTab, pageApi, readParams, setParams, sleep, waitFor, type Param, type Shim, type Tab, type Ui } from '../page';

// A drawing that was opened earlier stays in the page, so only what is really on top counts.
const LOCKED = `[...document.querySelectorAll('.take-connection-lock')].find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })`;
const LOADING = `[...document.querySelectorAll('.loading-progress-message')].some((e) => /drawing/i.test(e.textContent) && e.getBoundingClientRect().width > 0)`;

// Inside the drawing frame.
const SHEET_ROWS = `[...document.querySelectorAll('#COsSheetManager ul.Wt-tv-root > li')]`;
const LABEL = `((li) => li.querySelector('.Wt-tv-c1 span[data-object-name="t"]'))`;
const SHEET_NAME = `((li) => (${LABEL}(li)?.textContent || '').replace(/\\s*\\(\\d+\\)$/, '').trim())`;
const ACTIVE_SHEET = `document.querySelector('.active_sheet_label')?.textContent.trim()`;
const LIST_TOGGLE = `[...document.querySelectorAll('.toggleBtn')].find((b) => /^Sheets/.test(b.dataset.originalTitle || b.title) && b.getBoundingClientRect().width > 0)`;
const LIST_SHOWN = `(${LABEL}(${SHEET_ROWS}[0] ?? document)?.getBoundingClientRect().height > 0)`;
/** The tab that sorts the list by sheet, while the list is open but sorted by reference. */
const BY_SHEET = `[...document.querySelectorAll('li[data-original-title="Sheet explorer"]')].find((li) => !li.classList.contains('active') && li.getBoundingClientRect().width > 0)`;
const MENU_ITEMS = `[...document.querySelectorAll('ul.xenon-sheet-tree-popupMenu li')].filter((e) => e.getBoundingClientRect().width > 0)`;

// In the page around it.
const DIALOG = `[...document.querySelectorAll('.ns-dialog-frame')].find((d) => d.getBoundingClientRect().width > 0 && d.querySelector('.select-item-title')?.textContent.trim() === 'Change configuration')`;
// The dialog also contains a hidden Cancel button.
const CANCEL = `[...${DIALOG}.querySelectorAll('.ns-dialog-button-cancel')].find((b) => b.getBoundingClientRect().width > 0)`;
const PICK_ROWS = `[...(${DIALOG}?.querySelectorAll('.child-item-container') ?? [])]`;

export interface Reference { elementId: string; idTag?: string; configuration?: string; versionId?: string; documentId?: string }
export interface Annotation { type: string; [payload: string]: unknown }
interface AnnotationBody { logicalId?: string; isDangling?: boolean; displayedValue?: string; measurement?: number; contents?: string; boundingBoxPoints?: Extent; startPoint?: { coordinate: number[] }; endPoint?: { coordinate: number[] } }
export interface View { name: string; viewId?: string; viewToPaperMatrix?: { items: number[] }; boundingBoxPoints?: Extent; reference?: Reference; errorState?: { value: number; description: string } }
export interface Sheet { name: string; width: number; height: number; scale?: { numerator: number; denumerator: number }; titleBlock?: { boundingBoxPoints?: Extent }; views: View[]; annotations: Annotation[] }
interface Property { name: string; value: unknown; propertyId: string; editable: boolean; valueType: string }

export const plainText = (raw: string) => raw.replace(/\\P/g, ' ').replace(/\\[A-Za-z][^;\\{}]*;/g, '').replace(/[{}]/g, '').trim();
export const bodyOf = (a: Annotation) => (Object.entries(a).find(([key]) => key !== 'type')?.[1] ?? {}) as AnnotationBody;

/** Why a dimension or symbol no longer means anything, if so. */
export function brokenBecause(a: Annotation): string | undefined {
  const body = bodyOf(a);
  if (body.isDangling === true) return 'lost what it was attached to';
  // After a change of configuration both ends can land on the same place, which Onshape does not report.
  return /^Onshape::Dimension::(?:Point|Line)To/.test(a.type) && body.measurement !== undefined && Math.abs(body.measurement) < 0.005 ? 'both ends are in the same place' : undefined;
}

const centerOf = (box: Extent | undefined) => (box ? ` near ${Math.round((box.min.x + box.max.x) / 2)}, ${Math.round((box.min.y + box.max.y) / 2)} mm` : '');

/** Dimensions that are still attached but show another value than before. */
export function changedDimensions(before: Sheet, after: Sheet): string[] {
  const old = new Map(before.annotations.filter((a) => a.type.startsWith('Onshape::Dimension')).map(bodyOf).map((b) => [b.logicalId, b]));
  return after.annotations.flatMap((a) => {
    const now = bodyOf(a);
    const was = now.logicalId === undefined ? undefined : old.get(now.logicalId);
    if (!was || brokenBecause(a) || was.measurement === undefined || now.measurement === undefined || Math.abs(was.measurement - now.measurement) < 0.005) return [];
    return [`${plainText(was.displayedValue ?? '')} -> ${plainText(now.displayedValue ?? '')}${centerOf(now.boundingBoxPoints)}`];
  });
}

/** "Hoogte=35+mm;Type=A" as shown to people: "Hoogte=35 mm, Type=A". */
export function readableConfiguration(raw: string | undefined): string {
  if (!raw || raw === 'default') return 'default configuration';
  return raw.split(';').map((part) => {
    const text = part.replace(/\+/g, ' ');
    try { return decodeURIComponent(text); } catch { return text; }
  }).join(', ');
}

/** Title block fields that still show "----", named after the label to their left. */
export function emptyFields(sheet: Sheet): string[] {
  const notes = sheet.annotations.filter((a) => a.type === 'Onshape::Note').map(bodyOf)
    .flatMap((n) => (n.boundingBoxPoints ? [{ text: plainText(n.contents ?? ''), box: n.boundingBoxPoints, middle: (n.boundingBoxPoints.min.y + n.boundingBoxPoints.max.y) / 2 }] : []));
  return notes.filter((n) => /^-{3,}$/.test(n.text)).map((field) => {
    const label = notes.filter((n) => n !== field && n.box.min.x < field.box.min.x && Math.abs(n.middle - field.middle) < 2)
      .sort((a, b) => b.box.min.x - a.box.min.x)[0];
    const name = label?.text.replace(/^-+|:$/g, '').trim();
    return name || 'unnamed field';
  });
}

/** The border drawn on the sheet, or the edge of the paper when there is none. */
export function frameOf(sheet: Sheet): Extent {
  const paper = { min: { x: 0, y: 0 }, max: { x: sheet.width, y: sheet.height } };
  const lines = sheet.annotations.filter((a) => a.type === 'Onshape::Line').map(bodyOf)
    .flatMap((l) => (l.startPoint && l.endPoint ? [[l.startPoint.coordinate, l.endPoint.coordinate] as [number[], number[]]] : []));
  const across = lines.filter(([a, b]) => Math.abs(a[0]! - b[0]!) > sheet.width * 0.8 && Math.abs(a[1]! - b[1]!) < 0.1).map(([a]) => a[1]!);
  const upright = lines.filter(([a, b]) => Math.abs(a[1]! - b[1]!) > sheet.height * 0.8 && Math.abs(a[0]! - b[0]!) < 0.1).map(([a]) => a[0]!);
  if (across.length < 2 || upright.length < 2) return paper;
  return { min: { x: Math.min(...upright), y: Math.min(...across) }, max: { x: Math.max(...upright), y: Math.max(...across) } };
}

/** Onshape reports a view larger than what is drawn: 5% of its longest side is added all around. */
export const viewMargin = (box: Extent) => Math.max(box.max.x - box.min.x, box.max.y - box.min.y) / 22;

/** Views, dimensions and symbols that stick out of the frame or cover the title block. */
export function misplaced(sheet: Sheet): string[] {
  const frame = frameOf(sheet);
  const block = sheet.titleBlock?.boundingBoxPoints;
  const items = [
    ...sheet.views.map((v) => ({ what: `view ${v.name}`, box: v.boundingBoxPoints, margin: v.boundingBoxPoints ? viewMargin(v.boundingBoxPoints) : 0 })),
    ...sheet.annotations.filter((a) => !/Line$|Circle$|Arc$|Note$/.test(a.type)).map((a) => {
      const body = bodyOf(a);
      return { what: `${a.type.split('::')[1]?.toLowerCase()} "${plainText(body.displayedValue ?? '')}"`, box: body.boundingBoxPoints, margin: 0 };
    }),
  ];
  return items.flatMap(({ what, box, margin }) => {
    if (!box) return [];
    const { min, max } = { min: { x: box.min.x + margin, y: box.min.y + margin }, max: { x: box.max.x - margin, y: box.max.y - margin } };
    const over = [['left', frame.min.x - min.x], ['right', max.x - frame.max.x], ['bottom', frame.min.y - min.y], ['top', max.y - frame.max.y]] as const;
    const out = over.filter(([, by]) => by > 0.5).map(([side, by]) => `${Math.round(by) || 1} mm at the ${side}`);
    if (out.length > 0) return [`${what} sticks out of the frame, ${out.join(' and ')}`];
    const covers = block && min.x < block.max.x && max.x > block.min.x && min.y < block.max.y - 0.5 && max.y > block.min.y;
    return covers ? [`${what} overlaps the title block`] : [];
  });
}

export function describeSheet(sheet: Sheet, tabs: Pick<Tab, 'id' | 'name'>[]): string {
  const lines = [`${sheet.name} (${sheet.width} x ${sheet.height} mm${sheet.scale?.numerator ? `, scale ${sheet.scale.numerator}:${sheet.scale.denumerator}` : ''})`];
  const groups = new Map<string, string[]>();
  for (const view of sheet.views) {
    const r = view.reference;
    const source = r?.elementId ? `${tabs.find((t) => t.id === r.elementId)?.name ?? `other document, tab ${r.elementId}`}${r.idTag ? `, part ${r.idTag}` : ''} [${readableConfiguration(r.configuration)}]${r.versionId ? `, version ${r.versionId}` : ''}` : 'no reference';
    groups.set(source, [...(groups.get(source) ?? []), view.name]);
    if (view.errorState?.value) lines.push(`  BROKEN VIEW ${view.name}: ${view.errorState.description || `error ${view.errorState.value}`}`);
  }
  for (const [source, names] of groups) lines.push(`  Views ${names.join(', ')}: ${source}`);
  const marks = sheet.annotations.filter((a) => !/Line$|Circle$|Arc$/.test(a.type) && a.type !== 'Onshape::Note');
  lines.push(`  ${marks.length} dimensions and symbols`);
  for (const a of sheet.annotations) {
    const body = bodyOf(a);
    const reason = brokenBecause(a);
    if (!reason) continue;
    lines.push(`  BROKEN ${a.type.split('::')[1]?.toLowerCase()} "${plainText(body.displayedValue ?? body.contents ?? '')}"${centerOf(body.boundingBoxPoints)} (${reason})`);
  }
  for (const problem of misplaced(sheet)) lines.push(`  MISPLACED ${problem}`);
  const empty = emptyFields(sheet);
  if (empty.length > 0) lines.push(`  Empty title block fields: ${empty.join(', ')}`);
  return lines.join('\n');
}

export async function exportSheets(shim: Shim, tab: Tab): Promise<Sheet[]> {
  const job = await pageApi<{ id: string }>(shim, `/api/drawings/${tab.path}/translations`, { formatName: 'DRAWING_JSON', level: 'full', storeInDocument: false, destinationName: tab.name });
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(1_000);
    const state = await pageApi<{ requestState: string; failureReason?: string; resultExternalDataIds?: string[] }>(shim, `/api/translations/${job.id}`);
    if (state.requestState === 'ACTIVE') continue;
    const id = state.resultExternalDataIds?.[0];
    if (state.requestState !== 'DONE' || !id) throw new OnshapeError('api', `Onshape could not export the drawing: ${state.failureReason ?? state.requestState}`);
    return (await pageApi<{ sheets: Sheet[] }>(shim, `/api/documents/d/${tab.path.split('/')[1]}/externaldata/${id}`)).sheets;
  }
  throw new OnshapeError('timeout', 'Onshape did not finish reading the drawing within a minute');
}

export async function findDrawing(shim: Shim, name: unknown): Promise<{ tab: Tab; all: Tab[] }> {
  const found = await findTab(shim, name === undefined ? undefined : asString(name, 'tab'));
  // Drawings are "application" tabs; asking for sheets of anything else gives an unclear error.
  if (found.tab.elementType !== 'APPLICATION') throw new OnshapeError('validation', `"${found.tab.name}" is not a drawing.`);
  return found;
}

const readProperties = async (shim: Shim, tab: Tab) => pageApi<{ href: string; properties: Property[] }>(shim, `/api/metadata/${tab.path}`);
const isText = (p: Property) => p.editable && ['STRING', 'DATE'].includes(p.valueType);

/** Match the requested names to properties, ignoring case. */
export function matchProperties(properties: Property[], wanted: Record<string, unknown>): Array<{ propertyId: string; name: string; value: string }> {
  return Object.entries(wanted).map(([name, value]) => {
    const property = properties.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!property || !isText(property)) {
      throw new OnshapeError('validation', `${property ? `"${property.name}" cannot be changed here` : `No property "${name}"`}. Available: ${properties.filter(isText).map((p) => p.name).join(', ')}. Nothing was changed.`);
    }
    if (typeof value !== 'string') throw new OnshapeError('validation', `"${name}" must be text. Nothing was changed.`);
    return { propertyId: property.propertyId, name: property.name, value };
  });
}

async function openDrawing(shim: Shim, tab: Tab, takeOver: boolean): Promise<Ui & Point2> {
  await openTab(shim, tab);
  const state = await waitFor<string>(shim, `${LOCKED} ? 'locked' : ${OPEN_EDITOR} && !${LOADING} ? 'ready' : null`, 'the drawing to load', 60_000);
  if (state === 'locked') {
    if (!takeOver) throw new OnshapeError('validation', `"${tab.name}" is open in another window, and only one window can have a drawing open. Ask the user to close it, or pass takeOver: true if they agree that it closes there.`);
    await clickElement(shim, LOCKED, 'the button that takes over the drawing');
  }
  await waitFor(shim, `!!${OPEN_EDITOR} && !${LOADING}`, 'the drawing to load', 60_000);
  const frame = await openEditor(shim);
  if (!frame) throw new OnshapeError('api', `The editor of "${tab.name}" is not showing`);
  await waitFor(frame, `!!${ACTIVE_SHEET} && !!${LIST_TOGGLE}`, 'the drawing to load', 60_000);
  return frame;
}

/** A drawing that was just loaded has no sheet list until its panel is opened once. */
async function openList(frame: Ui): Promise<void> {
  if (!(await frame.evaluate<boolean>(`${LIST_SHOWN} || !!${BY_SHEET}`))) {
    await sleep(500);
    await clickElement(frame, LIST_TOGGLE, 'the button that opens the sheet list');
    await waitFor(frame, `${LIST_SHOWN} || !!${BY_SHEET}`, 'the sheet list to open', 20_000);
    await sleep(600);
  }
  if (!(await frame.evaluate<boolean>(LIST_SHOWN))) {
    await clickElement(frame, BY_SHEET, '"Sort by sheet"');
    await waitFor(frame, LIST_SHOWN, 'the list sorted by sheet');
    await sleep(300);
  }
}

/** The update button is only enabled when the models changed after the drawing. Hidden toolbars hold copies of it. */
const outdatedNote = async (frame: Ui) => ((await frame.evaluate<boolean>(`[...document.querySelectorAll('[data-object-name="button_ID_OSUPDATE"]')].some((b) => b.getBoundingClientRect().width > 0 && !b.classList.contains('disabled'))`))
  ? '\nThe models changed since this drawing was updated. To update it: do_steps, click "Update from this workspace".' : '');

async function openSheet(frame: Ui, name: string): Promise<void> {
  await openList(frame);
  const names = (await frame.evaluate<string[]>(`${SHEET_ROWS}.map(${SHEET_NAME})`)) ?? [];
  if (names.filter((n) => n === name).length !== 1) throw new OnshapeError('validation', `No single sheet named "${name}". Sheets: ${names.join(', ')}`);
  const row = `${SHEET_ROWS}.find((li) => ${SHEET_NAME}(li) === ${js(name)})`;
  if ((await frame.evaluate<string>(ACTIVE_SHEET)) !== name) {
    await clickElement(frame, `${LABEL}(${row})`, `sheet "${name}"`, 'double');
    await waitFor(frame, `${ACTIVE_SHEET} === ${js(name)}`, `sheet "${name}" to open`, 20_000);
    await sleep(1_000);
  }
  if (await frame.evaluate<boolean>(`(() => { const ul = ${row}.querySelector(':scope > ul'); return !!ul?.children.length && ul.getBoundingClientRect().height === 0; })()`)) {
    await clickElement(frame, `${row}.querySelector(':scope > .Wt-item .Wt-ctrl')`, 'the arrow in front of the sheet');
    await sleep(600);
  }
}

/** Set the values in the open dialog and accept it. False when they were already set. */
async function completeConfiguration(shim: Shim, model: { name: string; isPart: boolean }, wanted: Record<string, unknown>): Promise<{ changed: boolean; params: Param[]; gone: string[] }> {
  const idle = `${DIALOG}?.querySelector('.select-item-generate-button')?.disabled === true`;
  // An assembly is used as a whole, so only a Part Studio lists parts to pick from.
  const ready = model.isPart ? `${idle} && ${PICK_ROWS}.length > 0` : idle;
  try {
    await waitFor(shim, `${DIALOG}?.querySelectorAll('.os-parameter-list-item').length > 0`, 'the configuration fields (does this model have a configuration?)', 15_000);
    await waitFor(shim, ready, 'the model in the dialog', 30_000);
    const before = await readParams(shim, DIALOG);
    const gone = await setParams(shim, DIALOG, wanted);
    const params = await readParams(shim, DIALOG);
    if (js(before) === js(params) || (await shim.evaluate<boolean>(idle))) {
      await clickElement(shim, CANCEL, 'the Cancel button');
      return { changed: false, params, gone };
    }
    await clickElement(shim, `${DIALOG}.querySelector('.select-item-generate-button')`, 'the Generate button');
    await waitFor(shim, ready, 'the model in the new configuration', 60_000);
    if (!model.isPart) await sleep(1_500); // Nothing on screen shows when an assembly is ready.
    const selected = `${PICK_ROWS}.some((r) => r.classList.contains('os-selected'))`;
    if (model.isPart && !(await shim.evaluate<boolean>(selected))) {
      const part = model.name;
      const names = (await shim.evaluate<string[]>(`${PICK_ROWS}.map((r) => r.textContent.trim())`)) ?? [];
      if (names.filter((n) => n === part).length !== 1) throw new OnshapeError('validation', `"${part}" cannot be picked in that configuration. It has: ${names.join(', ')}. Nothing was changed.`);
      await clickElement(shim, `${PICK_ROWS}.find((r) => r.textContent.trim() === ${js(part)})`, `"${part}"`);
      await waitFor(shim, selected, `"${part}" to be selected`);
    }
    await clickElement(shim, `${DIALOG}.querySelector('.ns-dialog-button-ok')`, 'the OK button');
    await waitFor(shim, `!${DIALOG}`, 'the dialog to close', 15_000);
    return { changed: true, params, gone };
  } catch (e) {
    if (await shim.evaluate<boolean>(`!!${DIALOG}`)) await clickElement(shim, CANCEL, 'the Cancel button').catch(() => {});
    throw e;
  }
}

/**
 * Whether the sheet list shows a part, not an assembly. Its marker reads
 * versionStyle-<tab>-[<version, for another document>-][<part>-]<true|false>-<configuration>
 */
export const isPartMarker = (marker: string) => !/^(?:true|false)-/.test(marker.replace(/^.*versionStyle-[0-9a-f]{24}-(?:[0-9a-f]{24}-)?/, ''));

/** Whether a reference has all values of a configuration written as get_drawing shows it, e.g. "Hoogte=35 mm, Type=A". */
export function hasConfiguration(marker: string, shown: string): boolean {
  const current = marker.replace(/^.*versionStyle-[0-9a-f]{24}-(?:.*?-)??(?:true|false)-/, '');
  if (shown === 'default configuration') return current === 'default';
  const encode = (text: string) => text.replace(/ /g, '+').replace(/[^A-Za-z0-9_]/g, (c) => `_${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  const values = current.split('_3B');
  return shown.split(', ').every((value) => values.includes(encode(value)));
}

async function changeConfiguration(shim: Shim, frame: Ui, sheet: string, reference: string | undefined, current: string | undefined, wanted: Record<string, unknown>): Promise<string> {
  const rows = `[...${SHEET_ROWS}.find((li) => ${SHEET_NAME}(li) === ${js(sheet)}).querySelectorAll('.xenon-reference-ele-parent')]`;
  const MARKER = `((r) => r.querySelector('.xenon-reference-version')?.className.match(/versionStyle-\\S*/)?.[0] || '')`;
  const all = (await frame.evaluate<Array<{ name: string; marker: string }>>(`${rows}.map((r) => ({ name: (${LABEL}(r)?.textContent || '').trim(), marker: ${MARKER}(r) }))`)) ?? [];
  const matches = all.filter((r) => (reference === undefined || r.name === reference) && (current === undefined || hasConfiguration(r.marker, current)));
  if (matches.length !== 1) {
    const which = [reference === undefined ? '' : ` named "${reference}"`, current === undefined ? '' : ` with ${current}`].join('');
    const hint = matches.length > 1 ? ' Name one with reference, and with current if the same model is shown in several configurations.' : '';
    throw new OnshapeError('validation', `${matches.length} models${which} on ${sheet}. It shows: ${all.map((r) => r.name).join(', ') || 'none'}.${hint}`);
  }
  const { name, marker } = matches[0]!;
  // Onshape sorts the list again after every change, so a row is found by what it shows, never by its place.
  const same = `${rows}.filter((r) => (${LABEL}(r)?.textContent || '').trim() === ${js(name)} && ${MARKER}(r) === ${js(marker)})`;
  await clickElement(frame, `${LABEL}(${same}[0])`, `reference "${name}"`, 'right');
  await clickElement(frame, `${MENU_ITEMS}.find((e) => /^Change configuration/.test(e.textContent.trim()))`, 'the "Change configuration" menu item');
  const { changed, params, gone } = await completeConfiguration(shim, { name, isPart: isPartMarker(marker) }, wanted);
  const values = `${params.map((p) => `${p.label}=${p.value}`).join(', ')}${gone.length > 0 ? ` (${gone.join(', ')} does not exist with these values)` : ''}`;
  if (!changed) return `"${name}" on ${sheet} already had these values (${values}).`;
  await waitFor(frame, `${rows}.length > 0 && ${same}.length === 0`, `the views of "${name}" to update`, 60_000);
  await sleep(1_500); // Dimensions are attached again just after the views.
  await deselect(shim); // Closing the dialog can select the line that was behind its button.
  await shim.hoverAt(700, 20); // The empty page header, so that nothing is highlighted in screenshots.
  return `"${name}" on ${sheet} now uses ${values}.`;
}

/** Leave the running command and clear the selection. Keys only reach the drawing while its frame has the focus. */
async function deselect(shim: Shim): Promise<void> {
  await shim.evaluate(`${OPEN_EDITOR}?.focus()`);
  await shim.pressShortcut('Escape');
  await sleep(200);
  await shim.pressShortcut('Escape');
  await sleep(200);
}

interface Rect { x: number; y: number; width: number; height: number }

type Unit = 'mm' | 'inch';
interface Paper { width: number; height: number; unit: Unit }

/** The camera of the drawing editor. It works in the units of the drawing, from the bottom left corner of the sheet. */
const CAMERA = 'window.getXeActiveDocument?.()?.getXeGsDevice?.()?.getZoomPanViewport?.()';
const PAPER = `(() => {
  const limits = ${CAMERA} && window.getXeActiveDocument().getXeDatabase().getPLIMMAX();
  const [width, height] = (limits ?? []).map((v) => Number(v.toFixed(6)));
  return width > 0 && height > 0 ? { width, height, unit: ${CAMERA}.getXeGsDevice().getUnitsPerMM() < 0.5 ? 'inch' : 'mm' } : null;
})()`;
/** Part of the drawing area that is filled, so that the edges of what was asked for stay visible. */
const ZOOM_FILL = 0.98;

/** Point the camera at an area and tell the server, as scrolling does. Returns where points then are on screen. */
const lookAt = (area: Rect) => `(() => {
  const v = ${CAMERA};
  const [wide, high] = [v.getVisiblePxWidth(), v.getVisiblePxHeight()];
  const height = Math.max(${area.height}, ${area.width} * high / wide) / ${ZOOM_FILL};
  const [x, y] = [${area.x + area.width / 2}, ${area.y + area.height / 2}];
  v.preventServerNotify(true);
  v.setTarget([x, y, 0]);
  v.setPosition([x, y, v.getPosition()[2]]);
  v.setFieldHeight(height);
  v.setFieldWidth(height * wide / high);
  v.preventServerNotify(false);
  const doc = window.getXeActiveDocument();
  const input = doc.getXeInputPointManager();
  input.sendViewStateToServer(doc);
  // The same calls as after scrolling. Without them the picture, or the map of what is under the pointer, stays the old one.
  const device = v.getXeGsDevice();
  device.invalidateViewports();
  device.invalidateScene();
  device.invalidateSelectionScene();
  input.InvalidateApertureSelection();
  const canvas = [...document.querySelectorAll('canvas')].map((c) => c.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const [origin, one] = [v.PointToSCS([0, 0, 0]), v.PointToSCS([1, 1, 0])];
  return { x: canvas.x + origin[0], y: canvas.y + origin[1], scale: one[0] - origin[0] };
})()`;

async function zoomDrawing(shim: Shim, frame: Ui & Point2, paper: Paper, area: Rect): Promise<string> {
  // The list lies on top of the drawing.
  if (await frame.evaluate<boolean>(LIST_SHOWN)) {
    await clickElement(frame, LIST_TOGGLE, 'the button that closes the sheet list');
    await waitFor(frame, `!${LIST_SHOWN}`, 'the sheet list to close');
  }
  await shim.hoverAt(700, 20); // The empty page header, so that nothing is highlighted in screenshots.
  const at = await frame.evaluate<Point2 & { scale: number }>(lookAt(area));
  if (!at) throw new OnshapeError('api', 'The drawing editor did not zoom');
  await sleep(500); // Text and line thickness are drawn again for the new size.
  const n = (value: number) => Number(value.toFixed(3));
  return `1 ${paper.unit} is ${n(at.scale)} px. A point at X, Y ${paper.unit} is on screen at x = ${n(at.x + frame.x)} + ${n(at.scale)} * X, y = ${n(at.y + frame.y)} - ${n(at.scale)} * Y.`;
}

export function asArea(value: unknown, paper: Paper): Rect {
  const { width: wide, height: high, unit } = paper;
  if (value === undefined) return { x: 0, y: 0, width: wide, height: high };
  if (!Array.isArray(value) || value.length !== 4) throw new OnshapeError('validation', `area must be [x, y, width, height] in ${unit}`);
  const [x, y, width, height] = value.map((v, i) => asNumber(v, `area[${i}]`)) as [number, number, number, number];
  const least = unit === 'inch' ? 0.2 : 5;
  if (width < least || height < least) throw new OnshapeError('validation', `area must be at least ${least} by ${least} ${unit}`);
  if (x < 0 || y < 0 || x + width > wide || y + height > high) throw new OnshapeError('validation', `area must lie on the sheet, which is ${wide} by ${high} ${unit}`);
  return { x, y, width, height };
}

function asValues(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length === 0) throw new OnshapeError('validation', `${name} must be an object with at least one value`);
  return value as Record<string, unknown>;
}

export const TAB = { type: 'string', description: 'Drawing tab name (default: the active tab)' };
const TAKE_OVER = { type: 'boolean', description: 'Close the drawing in the window that has it open now. Only if the user agrees.' };

export function makeDrawingTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const write = <T,>(fn: () => Promise<T>) => schedule(fn, { kind: 'write', spacingMs: 300 });
  const takeOver = (value: unknown) => (value === undefined ? false : asBool(value, 'takeOver'));
  return [
    {
      name: 'get_drawing',
      description: 'Read a drawing without opening it: its properties, and per sheet the views with their configuration, broken dimensions, anything outside the frame or over the title block, and empty title block fields. Positions are in mm from the bottom left corner.',
      inputSchema: { type: 'object', properties: { tab: TAB, sheet: { type: 'string', description: 'Only this sheet' } } },
      handler: async (args) => write(async () => {
        const { tab, all } = await findDrawing(shim, args.tab);
        const [{ properties }, sheets] = await Promise.all([readProperties(shim, tab), exportSheets(shim, tab)]);
        const chosen = args.sheet === undefined ? sheets : sheets.filter((s) => s.name === args.sheet);
        if (chosen.length === 0) throw new OnshapeError('validation', `No sheet "${args.sheet}". Sheets: ${sheets.map((s) => s.name).join(', ')}`);
        const values = properties.filter((p) => isText(p) && p.value).map((p) => `${p.name}=${p.value}`).join(', ');
        return [`Drawing "${tab.name}", ${sheets.length} sheets`, `Properties: ${values}`, ...chosen.map((s) => describeSheet(s, all))].join('\n');
      }),
    },
    {
      name: 'set_drawing_properties',
      description: 'Set properties of a drawing, such as Title 1, Title 2 or Drawn by. Title blocks that use them update on every sheet. Works without opening the drawing.',
      inputSchema: {
        type: 'object',
        properties: { tab: TAB, properties: { type: 'object', description: 'Text by property name, e.g. {"Title 1": "Kitchen", "Title 2": "001-26"}' } },
        required: ['properties'],
      },
      handler: async (args) => write(async () => {
        const wanted = asValues(args.properties, 'properties');
        const { tab } = await findDrawing(shim, args.tab);
        const { href, properties } = await readProperties(shim, tab);
        const changes = matchProperties(properties, wanted);
        await pageApi(shim, `/api/metadata/${tab.path}`, { jsonType: 'metadata-element', href, properties: changes.map(({ propertyId, value }) => ({ propertyId, value })) });
        const after = (await readProperties(shim, tab)).properties;
        const wrong = changes.filter((c) => (after.find((p) => p.propertyId === c.propertyId)?.value ?? '') !== c.value);
        if (wrong.length > 0) throw new OnshapeError('api', `Onshape did not keep: ${wrong.map((c) => c.name).join(', ')}`);
        return `Set on "${tab.name}": ${changes.map((c) => `${c.name}=${c.value}`).join(', ')}`;
      }),
    },
    {
      name: 'open_drawing_sheet',
      description: 'Open a drawing and show one of its sheets, for example before a screenshot.',
      inputSchema: { type: 'object', properties: { tab: TAB, sheet: { type: 'string' }, takeOver: TAKE_OVER } },
      handler: async (args) => write(async () => {
        const { tab } = await findDrawing(shim, args.tab);
        const frame = await openDrawing(shim, tab, takeOver(args.takeOver));
        await (args.sheet === undefined ? openList(frame) : openSheet(frame, asString(args.sheet, 'sheet')));
        const names = await frame.evaluate<string[]>(`${SHEET_ROWS}.map(${SHEET_NAME})`);
        return `Showing ${await frame.evaluate<string>(ACTIVE_SHEET)} of "${tab.name}". Sheets: ${names?.join(', ')}${await outdatedNote(frame)}`;
      }),
    },
    {
      name: 'zoom_drawing',
      description: 'Zoom in on part of a sheet, or show the whole sheet again. Returns how to turn mm on the sheet into positions for do_steps.',
      inputSchema: {
        type: 'object',
        properties: { tab: TAB, sheet: { type: 'string', description: 'Default: the sheet that is showing' }, area: { type: 'array', items: { type: 'number' }, description: '[x, y, width, height] in mm, x and y being the bottom left corner. Leave out for the whole sheet.' }, takeOver: TAKE_OVER },
      },
      handler: async (args) => write(async () => {
        const { tab } = await findDrawing(shim, args.tab);
        const frame = await openDrawing(shim, tab, takeOver(args.takeOver));
        const wanted = args.sheet === undefined ? undefined : asString(args.sheet, 'sheet');
        if (wanted !== undefined && wanted !== await frame.evaluate<string>(ACTIVE_SHEET)) await openSheet(frame, wanted);
        const paper = await waitFor<Paper>(frame, PAPER, 'the size of the sheet');
        const area = asArea(args.area, paper);
        const position = await zoomDrawing(shim, frame, paper, area);
        return `Showing ${args.area === undefined ? '' : `${area.width} x ${area.height} ${paper.unit} of `}${await frame.evaluate<string>(ACTIVE_SHEET)}. ${position}`;
      }),
    },
    {
      name: 'set_drawing_configuration',
      description: 'Change the configuration of a model shown on a sheet, for all its views there, then check that sheet for dimensions that broke or now show another value.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB,
          sheet: { type: 'string' },
          reference: { type: 'string', description: 'Part or assembly name in the sheet list. Needed if the sheet shows several.' },
          current: { type: 'string', description: 'Its configuration now, as get_drawing shows it. Needed if the same model is there in several configurations.' },
          configuration: { type: 'object', description: 'Values by input name, e.g. {"Width": "600 mm", "Door": "Left"}. Omitted ones keep their value.' },
          takeOver: TAKE_OVER,
        },
        required: ['sheet', 'configuration'],
      },
      handler: async (args) => write(async () => {
        const sheet = asString(args.sheet, 'sheet');
        const wanted = asValues(args.configuration, 'configuration');
        const reference = args.reference === undefined ? undefined : asString(args.reference, 'reference');
        const current = args.current === undefined ? undefined : asString(args.current, 'current');
        const { tab, all } = await findDrawing(shim, args.tab);
        const [frame, before] = await Promise.all([openDrawing(shim, tab, takeOver(args.takeOver)), exportSheets(shim, tab)]);
        await openSheet(frame, sheet);
        const result = await changeConfiguration(shim, frame, sheet, reference, current, wanted);
        const after = (await exportSheets(shim, tab)).find((s) => s.name === sheet);
        const old = before.find((s) => s.name === sheet);
        const changed = old && after ? changedDimensions(old, after) : [];
        const values = changed.length > 0 ? `\n  CHANGED dimensions, check that they still measure what was meant: ${changed.join('; ')}` : '';
        return `${result}${after ? `\n${describeSheet(after, all)}` : ''}${values}${await outdatedNote(frame)}`;
      }),
    },
  ];
}
