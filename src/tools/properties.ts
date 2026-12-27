import { OnshapeError } from '../errors';
import { asBool, asString, asStringArray } from '../validate';
import type { ScheduleFn } from '../rateLimiter';
import type { ToolSpec } from '../toolTypes';
import { describe, describeInputs, encode, expand, findInput, inputName, type Configuration, type ConfigurationInput } from '../configuration';
import { findTab, pageApi, type Shim, type Tab } from '../page';

const SHOWN = ['Name', 'Part number', 'Description', 'Material'];
const ORIGIN = 'https://cad.onshape.com';
/** More than this in one call is more likely a mistake than a cabinet. */
const LIMIT = 200;

interface Material { id: string; displayName: string; libraryName: string; properties?: unknown[] }
export interface Property { name: string; value: unknown; propertyId: string; editable: boolean; valueType: string }
interface Item { partId?: string; properties: Property[] }
interface Definition { configurationParameters: ConfigurationInput[]; [key: string]: unknown }
interface Library { displayName: string; propertyDefinitions: Array<{ name: string; [key: string]: unknown }>; materials: Array<{ id: string; displayName: string; propertyValues: Record<string, string> }> }
/** The parts of a Part Studio in one configuration, by id. An assembly is one item with the id "". */
type Read = Map<string, Property[]>;

const readDefinition = (shim: Shim, tab: Tab) => pageApi<Definition>(shim, `/api/v10/elements/${tab.path}/configuration`);
const metadataPath = (tab: Tab, partId: string, configuration?: Configuration) => `/api/metadata/${tab.path}${partId ? `/p/${encodeURIComponent(partId)}` : ''}${configuration && Object.keys(configuration).length > 0 ? `?configuration=${encodeURIComponent(encode(configuration))}` : ''}`;

/** Run the work a few at a time: Onshape computes the model for every configuration. */
async function inParallel<T, R>(items: T[], work: (item: T) => Promise<R>, lanes = 6): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await work(items[i]!); }
  }));
  return results;
}

async function read(shim: Shim, tab: Tab, configuration: Configuration): Promise<Read> {
  if (tab.elementType === 'ASSEMBLY') return new Map([['', (await pageApi<Item>(shim, metadataPath(tab, '', configuration))).properties]]);
  const query = Object.keys(configuration).length > 0 ? `?configuration=${encodeURIComponent(encode(configuration))}` : '';
  const { items } = await pageApi<{ items: Item[] }>(shim, `/api/v10/metadata/${tab.path}/p${query}`);
  return new Map(items.map((i) => [i.partId!, i.properties]));
}

const isMaterial = (p: Property) => p.name === 'Material';
export const shownValue = (p: Property | undefined): string => (p && isMaterial(p) ? (p.value as Material | null)?.displayName ?? '' : String(p?.value ?? ''));
const nameOf = (properties: Property[] | undefined) => shownValue(properties?.find((p) => p.name === 'Name'));

/** Properties per part: once when they are the same everywhere, otherwise per configuration. */
export function describeProperties(inputs: ConfigurationInput[], configurations: Configuration[], reads: Read[], only?: string[], names: string[] = SHOWN): string {
  const ids = [...new Set(reads.flatMap((r) => [...r.keys()]))].filter((id) => only === undefined || only.includes(id));
  return ids.map((id) => {
    const present = reads.flatMap((r, i) => (r.has(id) ? [i] : []));
    const value = (i: number, name: string) => shownValue(reads[i]!.get(id)!.find((p) => p.name === name)) || 'EMPTY';
    const varying = names.filter((n) => new Set(present.map((i) => value(i, n))).size > 1);
    const fixed = names.filter((n) => !varying.includes(n)).map((n) => `${n}=${value(present[0]!, n)}`);
    const rows = varying.length > 0 ? present.map((i) => `  ${describe(inputs, configurations[i]!)}: ${varying.map((n) => `${n}=${value(i, n)}`).join(', ')}`) : [];
    const absent = present.length < reads.length ? [`  Does not exist in ${reads.length - present.length} of ${reads.length} configurations`] : [];
    return [`${id ? `Part ${id}` : 'The assembly itself'}${fixed.length > 0 ? `, everywhere: ${fixed.join(', ')}` : ''}`, ...rows, ...absent].join('\n');
  }).join('\n');
}

async function loadMaterials(shim: Shim): Promise<Library[]> {
  const settings = await pageApi<{ libraries?: LibraryLink[]; companyLibraries?: LibraryLink[] }>(shim, '/api/v14/users/settings/materiallibraries');
  const links = [...(settings.libraries ?? []), ...(settings.companyLibraries ?? [])];
  return Promise.all(links.map((l) => pageApi<Library>(shim, `/api/v14/materials/libraries/d/${l.documentId}/${l.versionId ? `v/${l.versionId}` : `w/${l.workspaceId}`}/e/${l.elementId}`)));
}
interface LibraryLink { documentId: string; versionId?: string; workspaceId?: string; elementId: string }

/** A material with everything Onshape stores on a part. Without the density the part would weigh nothing. */
export function findMaterial(libraries: Library[], name: string): Material {
  const matches = libraries.flatMap((l) => l.materials.filter((m) => m.displayName.toLowerCase() === name.toLowerCase()).map((m) => ({ l, m })));
  // The user's own libraries come before Onshape's.
  const first = matches[0];
  if (!first) {
    const near = libraries.flatMap((l) => l.materials.map((m) => m.displayName)).filter((n) => n.toLowerCase().includes(name.toLowerCase().split(' ')[0]!)).slice(0, 15);
    throw new OnshapeError('validation', `No material "${name}" in ${libraries.map((l) => l.displayName).join(', ') || 'your libraries'}.${near.length > 0 ? ` Similar: ${near.join(', ')}.` : ''} Nothing was changed.`);
  }
  const { l, m } = first;
  return { id: m.id, displayName: m.displayName, libraryName: l.displayName, properties: l.propertyDefinitions.filter((d) => m.propertyValues[d.name] !== undefined).map((d) => ({ name: d.name, value: m.propertyValues[d.name], type: d.type, displayName: d.displayName, units: d.units, category: d.category, description: d.description })) };
}

/** The id of a part given by id or by its name in any configuration. */
export function findPart(reads: Read[], part: string | undefined, isAssembly: boolean): string {
  if (isAssembly) {
    if (part !== undefined) throw new OnshapeError('validation', 'Leave out part: in an assembly only its own properties can be set. Open the Part Studio for the parts. Nothing was changed.');
    return '';
  }
  const names = new Map<string, Set<string>>();
  for (const r of reads) for (const [id, properties] of r) names.set(id, (names.get(id) ?? new Set()).add(nameOf(properties)));
  const listed = [...names].map(([id, n]) => `${id} ${[...n].join('/')}`).join(', ');
  if (part === undefined) throw new OnshapeError('validation', `Name a part in every row. Parts: ${listed}. Nothing was changed.`);
  if (names.has(part)) return part;
  const matches = [...names].filter(([, n]) => n.has(part)).map(([id]) => id);
  if (matches.length !== 1) throw new OnshapeError('validation', `${matches.length} parts are named "${part}". Parts: ${listed}. Nothing was changed.`);
  return matches[0]!;
}

function pickProperty(properties: Property[], name: string): Property {
  const usable = (p: Property) => p.editable && (isMaterial(p) || ['STRING', 'DATE'].includes(p.valueType));
  const property = properties.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!property || !usable(property)) throw new OnshapeError('validation', `${property ? `"${property.name}" cannot be changed here` : `No property "${name}"`}. Available: ${properties.filter(usable).map((p) => p.name).join(', ')}. Nothing was changed.`);
  return property;
}

interface Answer { status: string; properties?: Array<{ status: string; errorMessage?: string }> }
/** Why values were refused. A value that was already there is no refusal. One row is answered without a list. */
export function refusals(result: Answer & { items?: Answer[] }): string[] {
  const fine = ['SUCCEEDED', 'NOTHING_TO_UPDATE'];
  return (result.items ?? [result]).flatMap((item) => {
    const failed = (item.properties ?? []).filter((p) => !fine.includes(p.status) && !fine.includes(p.errorMessage ?? '')).map((p) => p.errorMessage || p.status);
    return failed.length > 0 || item.properties?.length || fine.includes(item.status) ? failed : [item.status];
  });
}

interface Row { part?: string; configuration?: Record<string, unknown>; properties: Record<string, string> }
export function asRows(value: unknown): Row[] {
  if (!Array.isArray(value) || value.length === 0) throw new OnshapeError('validation', 'rows must be a list with at least one row');
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return value.map((raw: unknown, i) => {
    if (!isObject(raw) || !isObject(raw.properties) || Object.keys(raw.properties).length === 0) throw new OnshapeError('validation', `rows[${i}] needs properties, e.g. {"Part number": "A-1"}`);
    if (raw.configuration !== undefined && !isObject(raw.configuration)) throw new OnshapeError('validation', `rows[${i}].configuration must be an object, e.g. {"Width": "600 mm"}`);
    for (const [name, v] of Object.entries(raw.properties)) if (typeof v !== 'string') throw new OnshapeError('validation', `rows[${i}]: "${name}" must be text`);
    return { part: raw.part === undefined ? undefined : asString(raw.part, `rows[${i}].part`), configuration: raw.configuration, properties: raw.properties as Record<string, string> };
  });
}

async function findModel(shim: Shim, name: unknown): Promise<Tab> {
  const { tab } = await findTab(shim, name === undefined ? undefined : asString(name, 'tab'));
  if (!['PARTSTUDIO', 'ASSEMBLY'].includes(tab.elementType)) throw new OnshapeError('validation', `"${tab.name}" is not a Part Studio or assembly.`);
  return tab;
}

function limited(configurations: Configuration[]): Configuration[] {
  if (configurations.length > LIMIT) throw new OnshapeError('validation', `That is ${configurations.length} configurations, at most ${LIMIT} at once. Name more values. Nothing was changed.`);
  return configurations;
}

async function setExcluded(shim: Shim, tab: Tab, wanted: Record<string, unknown>): Promise<string[]> {
  const definition = await readDefinition(shim, tab);
  const changes = Object.entries(wanted).map(([name, raw]) => ({ input: findInput(definition.configurationParameters, name), excluded: !asBool(raw, `countsForProperties["${name}"]`) }))
    .filter(({ input, excluded }) => input.isCosmetic !== excluded);
  if (changes.length === 0) return [];
  for (const { input, excluded } of changes) input.isCosmetic = excluded;
  // Refuse to write over a change that was made after reading.
  await pageApi(shim, `/api/v10/elements/${tab.path}/configuration`, { ...definition, btType: 'BTConfigurationUpdateCall-2933', rejectMicroversionSkew: true });
  const after = (await readDefinition(shim, tab)).configurationParameters;
  const failed = changes.filter(({ input, excluded }) => after.find((i) => i.parameterId === input.parameterId)?.isCosmetic !== excluded);
  if (failed.length > 0) throw new OnshapeError('api', `Onshape did not keep the setting of ${failed.map(({ input }) => inputName(input)).join(', ')}.`);
  return changes.map(({ input, excluded }) => `${inputName(input)} ${excluded ? 'no longer counts' : 'now counts'} for properties`);
}

export function makePropertyTools(shim: Shim, schedule: ScheduleFn): ToolSpec[] {
  const write = <T,>(fn: () => Promise<T>) => schedule(fn, { kind: 'write', spacingMs: 300 });
  const TAB = { type: 'string', description: 'Part Studio or assembly tab (default: the active tab)' };
  const CONFIGURATION = { type: 'object', description: 'Values by input name, e.g. {"Height": "Bar"}. A list or checkbox that is left out means all its values.' };
  return [
    {
      name: 'get_properties',
      description: 'Name, part number, description and material of every part, or of an assembly itself, in all configurations at once. Shows what is EMPTY and which inputs are excluded from properties.',
      inputSchema: { type: 'object', properties: { tab: TAB, parts: { type: 'array', items: { type: 'string' }, description: 'Only these parts, by id or name' }, configuration: CONFIGURATION } },
      handler: async (args) => write(async () => {
        const tab = await findModel(shim, args.tab);
        const inputs = (await readDefinition(shim, tab)).configurationParameters;
        const configurations = limited(expand(inputs, args.configuration as Record<string, unknown> | undefined));
        const reads = await inParallel(configurations, (c) => read(shim, tab, c));
        const only = args.parts === undefined ? undefined : asStringArray(args.parts, 'parts').map((p) => findPart(reads, p, tab.elementType === 'ASSEMBLY'));
        return [`"${tab.name}", ${configurations.length} configuration${configurations.length === 1 ? '' : 's'}${inputs.length > 0 ? `. Inputs: ${describeInputs(inputs)}` : ''}`, describeProperties(inputs, configurations, reads, only)].join('\n');
      }),
    },
    {
      name: 'set_properties',
      description: 'Fill in names, part numbers, descriptions and materials of parts, or of an assembly itself, per configuration, all in one call. Fills the "Configured properties" table of Onshape and checks the result.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB,
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                part: { type: 'string', description: 'Part id or name. Leave out for an assembly.' },
                configuration: { ...CONFIGURATION, description: `${CONFIGURATION.description} Without configuration the value is the same everywhere, except where the table already has a value.` },
                properties: { type: 'object', description: 'Text by property name, e.g. {"Part number": "A-1", "Material": "MDF 18 mm"}. "" clears a text.' },
              },
              required: ['properties'],
            },
          },
          countsForProperties: { type: 'object', description: 'Change "Exclude from properties" of inputs first, e.g. {"Height": false} when a length should not matter for part numbers.' },
        },
      },
      handler: async (args) => write(async () => {
        const tab = await findModel(shim, args.tab);
        const isAssembly = tab.elementType === 'ASSEMBLY';
        const rows = args.rows === undefined && args.countsForProperties !== undefined ? [] : asRows(args.rows);
        let inputs = (await readDefinition(shim, tab)).configurationParameters;
        const settings = args.countsForProperties as Record<string, unknown> | undefined;
        // Plan with the settings as they will be, so that a mistake in a row is found before anything changes.
        for (const [name, counts] of Object.entries(settings ?? {})) findInput(inputs, name).isCosmetic = !asBool(counts, `countsForProperties["${name}"]`);

        const planned = rows.map((row) => ({ row, configurations: limited(expand(inputs, row.configuration)) }));
        const all = limited([...new Map(planned.flatMap((p) => p.configurations).map((c) => [encode(c), c])).values()]);
        const reads = new Map((await inParallel(all, async (c) => [encode(c), await read(shim, tab, c)] as const)));
        const materials = rows.some((r) => Object.keys(r.properties).some((n) => n.toLowerCase() === 'material')) ? await loadMaterials(shim) : [];

        interface Change { href: string; partId: string; label: string; checks: Configuration[]; values: Array<{ propertyId: string; name: string; value: unknown; shown: string }> }
        const skipped: string[] = [];
        const changes = new Map<string, Change>();
        for (const { row, configurations } of planned) {
          const partId = findPart([...reads.values()], row.part, isAssembly);
          const present = configurations.filter((c) => reads.get(encode(c))!.has(partId));
          if (present.length === 0) throw new OnshapeError('validation', `Part ${row.part} does not exist in the configurations of its row. Nothing was changed.`);
          if (present.length < configurations.length) skipped.push(`${row.part} in ${configurations.length - present.length} configurations`);
          const values = Object.entries(row.properties).map(([name, value]) => {
            const property = pickProperty(reads.get(encode(present[0]!))!.get(partId)!, name);
            // Onshape answers "succeeded" to an empty material and keeps the old one.
            if (isMaterial(property) && value === '') throw new OnshapeError('validation', 'A material cannot be cleared here, only replaced. Remove it in the "Configured properties" table. Nothing was changed.');
            const material = isMaterial(property) ? findMaterial(materials, value) : undefined;
            return { propertyId: property.propertyId, name: property.name, value: material ?? value, shown: material?.displayName ?? value };
          });
          const everywhere = row.configuration === undefined || inputs.length === 0;
          for (const target of everywhere ? [undefined] : present) {
            const href = `${ORIGIN}${metadataPath(tab, partId, target)}`;
            const change = changes.get(href) ?? { href, partId, label: `${row.part ?? tab.name}${target ? ` at ${describe(inputs, target)}` : ''}`, checks: target ? [target] : present, values: [] };
            // A later row wins, as it would when filling in the table by hand.
            change.values = [...change.values.filter((v) => !values.some((n) => n.propertyId === v.propertyId)), ...values];
            changes.set(href, change);
          }
        }

        const done = settings ? await setExcluded(shim, tab, settings) : [];
        if (done.length > 0) inputs = (await readDefinition(shim, tab)).configurationParameters;
        const list = [...changes.values()];
        if (list.length > 0) {
          const where = tab.path.split('/').slice(0, 4).join('/');
          const result = await pageApi<Answer & { items?: Answer[] }>(shim, `/api/v10/metadata/${where}`, { items: list.map(({ href, values }) => ({ href, properties: values.map(({ propertyId, value }) => ({ propertyId, value })) })) });
          const failed = refusals(result);
          if (failed.length > 0) throw new OnshapeError('api', `Onshape refused ${failed.length} values: ${[...new Set(failed)].join('; ')}. Check with get_properties what was kept.`);
        }

        const after = new Map((await inParallel(all, async (c) => [encode(c), await read(shim, tab, c)] as const)));
        // A value for everywhere gives way to a row of the same call that names a configuration.
        const own = new Set(list.filter((c) => c.checks.length === 1 && c.href.includes('?')).flatMap((c) => c.values.map((v) => `${c.partId}|${encode(c.checks[0]!)}|${v.propertyId}`)));
        const wrong = list.flatMap((c) => c.checks.flatMap((at) => c.values.flatMap((v) => {
          if (!c.href.includes('?') && own.has(`${c.partId}|${encode(at)}|${v.propertyId}`)) return [];
          const shown = shownValue(after.get(encode(at))!.get(c.partId)?.find((p) => p.propertyId === v.propertyId));
          return shown === v.shown ? [] : [`${c.label.split(' at ')[0]} at ${describe(inputs, at) || 'default'} still shows ${v.name}=${shown || 'EMPTY'}`];
        })));
        const values = list.reduce((sum, c) => sum + c.values.length, 0);
        const loose = rows.some((r) => r.configuration !== undefined) ? inputs.filter((i) => !i.isCosmetic && !i.options && !/Boolean/.test(i.btType) && !rows.every((r) => r.configuration && Object.keys(r.configuration).some((n) => findInput(inputs, n) === i))) : [];
        return [
          ...done.map((d) => `${d}.`),
          ...(list.length > 0 ? [`Set ${values} values in ${list.length} rows of "${tab.name}"${wrong.length === 0 ? ', and read them back.' : '.'}`] : []),
          ...(wrong.length > 0 ? [`NOT CHANGED: ${wrong.slice(0, 20).join('; ')}${wrong.length > 20 ? ` and ${wrong.length - 20} more` : ''}.${list.some((c) => !c.href.includes('?')) ? ' Where the table has its own value, set it with a configuration.' : ''}`] : []),
          ...(skipped.length > 0 ? [`Skipped, because the part does not exist there: ${skipped.join(', ')}.`] : []),
          ...(loose.length > 0 ? [`These values only hold at the default of ${loose.map(inputName).join(', ')}. If that should not matter, call again with countsForProperties {${loose.map((i) => `"${inputName(i)}": false`).join(', ')}}.`] : []),
        ].join('\n') || 'Nothing to change.';
      }),
    },
  ];
}
