import { OnshapeError } from './errors';

/** The configuration inputs of a tab, and which combinations of them exist. Nothing here talks to Onshape. */

interface Condition { btType: string; operation?: string; children?: Condition[]; parameterId?: string; value?: string; inArray?: boolean }
export interface ConfigurationInput {
  btType: string; parameterId: string; parameterName: string;
  /** Onshape's name for "Exclude from properties". */
  isCosmetic: boolean;
  defaultValue?: string | boolean; visibilityCondition?: Condition;
  options?: Array<{ option: string; optionName: string }>;
  rangeAndDefault?: { defaultValue: number; units: string };
}
/** The value of every input, by input id. */
export type Configuration = Record<string, string>;

/** Choices that can be listed. A length or text can be anything. */
const choices = (input: ConfigurationInput): string[] | undefined => (input.options ? input.options.map((o) => o.option) : /Boolean/.test(input.btType) ? ['true', 'false'] : undefined);

function defaultOf(input: ConfigurationInput): string {
  const range = input.rangeAndDefault;
  return range ? `${range.defaultValue} ${range.units}`.trim() : String(input.defaultValue ?? '');
}

/** Whether an input is offered with these values. A rule this code does not know counts as offered. */
export function isShown(condition: Condition | undefined, values: Configuration): boolean {
  if (condition?.btType.startsWith('BTParameterVisibilityAlwaysHidden')) return false;
  if (condition?.btType.startsWith('BTParameterVisibilityOnEqual') && !condition.inArray) return values[condition.parameterId!] === String(condition.value);
  if (condition?.btType.startsWith('BTParameterVisibilityLogical')) {
    const children = (condition.children ?? []).map((c) => isShown(c, values));
    if (condition.operation === 'OR') return children.length === 0 || children.some(Boolean);
    if (condition.operation === 'NOT') return !children.some(Boolean);
    return children.every(Boolean);
  }
  return true;
}

export const inputName = (input: ConfigurationInput) => input.parameterName || input.parameterId;

export function findInput(inputs: ConfigurationInput[], name: string): ConfigurationInput {
  const input = inputs.find((i) => i.parameterId === name) ?? inputs.find((i) => inputName(i).toLowerCase() === name.toLowerCase());
  if (!input) throw new OnshapeError('validation', `No configuration input "${name}". Inputs: ${inputs.map(inputName).join(', ') || 'none'}. Nothing was changed.`);
  return input;
}

function asValue(input: ConfigurationInput, raw: unknown): string {
  const value = String(raw);
  const known = choices(input);
  // The name wins: the option shown as "Bar" can have the id "Default".
  const option = input.options?.find((o) => o.optionName.toLowerCase() === value.toLowerCase()) ?? input.options?.find((o) => o.option === value);
  const found = option?.option ?? value;
  if (known && !known.includes(found)) throw new OnshapeError('validation', `"${inputName(input)}" has no option "${value}". Options: ${input.options?.map((o) => o.optionName).join(', ') ?? 'true, false'}. Nothing was changed.`);
  return found;
}

/**
 * Every configuration that fits the wanted values. An input that was left out takes all its choices,
 * unless it does not count for properties, is not offered, or can be anything: then its default.
 */
export function expand(inputs: ConfigurationInput[], wanted: Record<string, unknown> = {}): Configuration[] {
  const given = new Map(Object.entries(wanted).map(([name, raw]) => { const input = findInput(inputs, name); return [input.parameterId, asValue(input, raw)]; }));
  let all: Configuration[] = [Object.fromEntries(inputs.map((i) => [i.parameterId, given.get(i.parameterId) ?? defaultOf(i)]))];
  for (const input of inputs) {
    if (given.has(input.parameterId)) continue;
    const options = input.isCosmetic ? undefined : choices(input);
    if (options) all = all.flatMap((c) => options.map((o) => ({ ...c, [input.parameterId]: o })));
  }
  const rest = inputs.filter((i) => !given.has(i.parameterId));
  const settled = all.map((c) => {
    const hidden = rest.filter((i) => !isShown(i.visibilityCondition, c));
    return { ...c, ...Object.fromEntries(hidden.map((i) => [i.parameterId, defaultOf(i)])) };
  });
  return [...new Map(settled.map((c) => [encode(c), c])).values()];
}

/** As Onshape writes a configuration: "Hoogte=20+mm;Type=A%2FB". */
export const encode = (configuration: Configuration) => Object.entries(configuration).map(([id, value]) => `${id}=${encodeURIComponent(value).replace(/%20/g, '+')}`).join(';');

/** As shown to people, with only the inputs that count for properties. */
export function describe(inputs: ConfigurationInput[], configuration: Configuration): string {
  return inputs.filter((i) => !i.isCosmetic && isShown(i.visibilityCondition, configuration))
    .map((i) => `${inputName(i)}=${i.options?.find((o) => o.option === configuration[i.parameterId])?.optionName ?? configuration[i.parameterId]}`).join(', ');
}

export function describeInputs(inputs: ConfigurationInput[]): string {
  return inputs.map((i) => `${inputName(i)}${i.options ? ` (${i.options.map((o) => o.optionName).join(' | ')})` : ''}${i.isCosmetic ? ' [excluded from properties]' : choices(i) ? '' : ` [any value, now read at ${defaultOf(i)}]`}`).join(', ');
}
