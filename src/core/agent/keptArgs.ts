import { fixedPattern } from '../text/pattern.js';
/**
 * What TILL keeps of an agent's call (C00 §2d, D343): no text of a field the act does not declare, nor one that stands where the
 * act takes something else (a list under a text, prose where one of a few values belongs).
 *
 * Such a text is read by nobody, and nobody knows what it is about: «comment: Hat seine Stelle verloren» beside a block is a word
 * about a customer that no erasure could find again. So it is not stored. The field's name stays, with a mark, and the call
 * is warned of or refused exactly as if the words stood there. Numbers, ids, codes and single words stay: they show what went wrong.
 *
 * The registry hands each act's input schema over once, at load (`declareInputSchema`); this file knows no act by itself.
 */

/** The verbs whose arguments carry another call: the field that names it, the one that holds its input, the rest. */
export const CARRIERS: Readonly<Record<string, { readonly verb: string; readonly input: string; readonly own: readonly string[] }>> = {
  call_tool: { verb: 'name', input: 'args', own: ['workspaceId', 'idempotencyKey', 'agentReason'] },
  explain_permission: { verb: 'verb', input: 'input', own: ['workspaceId'] },
};
/** The verbs that carry a list of calls of ONE verb, whose own schema leaves the items open. */
export const BATCHES: Readonly<Record<string, { readonly verb: string; readonly items: string }>> = {
  post_entries: { verb: 'post_entry', items: 'items' },
};

type Args = Record<string, unknown>;
const isRecord = (v: unknown): v is Args => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `call` for each call that the arguments of `verb` carry. Anything that is no well-formed call is handed on with the verb ''. */
export function mapCarried(verb: string, args: Args, call: (verb: string, args: unknown) => unknown): Args {
  const one = Object.hasOwn(CARRIERS, verb) ? CARRIERS[verb] : undefined;
  if (one !== undefined && args[one.input] !== undefined) {
    const called = args[one.verb];
    return { ...args, [one.input]: call(typeof called === 'string' ? called : '', args[one.input]) };
  }
  const many = Object.hasOwn(BATCHES, verb) ? BATCHES[verb] : undefined;
  const items = many === undefined ? undefined : args[many.items];
  return many !== undefined && Array.isArray(items) ? { ...args, [many.items]: items.map((item) => call(many.verb, item)) } : args;
}

interface Spec {
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly additionalProperties?: unknown;
  readonly items?: unknown;
  readonly anyOf?: readonly unknown[];
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly format?: string;
}
const SCHEMAS = new Map<string, Spec>();
/** Register what an act takes (the registry, once per verb). */
export function declareInputSchema(verb: string, schema: object): void {
  SCHEMAS.set(verb, schema);
}

/** Every act knows them, whether its schema names them or not. */
const TRANSPORT: ReadonlySet<string> = new Set(['workspaceId', 'idempotencyKey', 'agentReason']);
const hasWords = (text: string): boolean => /\S\s+\S/u.test(text);
/** Under a field the act does not declare: a record, so that an act which reads it all the same refuses it and never writes it. */
const NOT_DECLARED = { omitted: true, reason: 'not_declared' } as const;
/** Where the act takes something else: still a text, so that the call is refused for its type as if the words stood there. */
const MISPLACED = 'omitted:not_declared';
/** Nobody nests a call this deep. What lies below is left out as a whole. */
const DEEPEST = 100;

/** `value` with `mark` in the place of its texts. */
function omitted(value: unknown, mark: unknown, depth = 0): unknown {
  if (typeof value === 'string') return hasWords(value) ? mark : value;
  if (depth > DEEPEST) return mark;
  if (Array.isArray(value)) return value.map((v) => omitted(v, mark, depth + 1));
  return isRecord(value) ? withFields(value, true, (_, v) => omitted(v, mark, depth + 1)) : value;
}
/** Each field through `f`. A name can hold words too: it stays only where the act takes any name (`closed` false) or declares it. */
function withFields(value: Args, closed: boolean, f: (key: string, v: unknown) => unknown, declared: object = {}): Args {
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [closed && hasWords(key) && !Object.hasOwn(declared, key) ? 'omitted' : key, f(key, v)]));
}

/** Does a text that holds words fit the field? */
const fits = (spec: Spec, text: string): boolean =>
  (spec.enum === undefined || spec.enum.includes(text)) && (spec.pattern === undefined || fixedPattern(spec.pattern).test(text)) && spec.format !== 'date';

function kept(declared: unknown, value: unknown, top = false): unknown {
  if (typeof value !== 'string' && !Array.isArray(value) && !isRecord(value)) return value;
  if (!isRecord(declared)) return value;
  const spec = declared as Spec;
  if (spec.anyOf !== undefined) {
    const told = JSON.stringify(value);
    const ways = spec.anyOf.map((s) => kept(s, value));
    return ways.find((way) => JSON.stringify(way) === told) ?? ways[0];
  }
  const types = spec.type === undefined ? undefined : [spec.type].flat();
  const is = typeof value === 'string' ? 'string' : Array.isArray(value) ? 'array' : 'object';
  if (types !== undefined && !types.includes(is)) return omitted(value, MISPLACED);
  if (typeof value === 'string') return hasWords(value) && !fits(spec, value) ? MISPLACED : value;
  if (Array.isArray(value)) return spec.items === undefined ? value : value.map((v) => kept(spec.items, v));
  // At the top `additionalProperties: true` only means that an unknown field is a warning. Below, it says that any field goes.
  const more = top ? false : (spec.additionalProperties ?? spec.properties === undefined);
  const field = (key: string, v: unknown): unknown => {
    if (top && TRANSPORT.has(key)) return typeof v === 'string' ? v : omitted(v, MISPLACED);
    if (spec.properties !== undefined && Object.hasOwn(spec.properties, key)) return kept(spec.properties[key], v);
    return more === true ? v : isRecord(more) ? kept(more, v) : omitted(v, NOT_DECLARED);
  };
  return withFields(value, more === false, field, spec.properties);
}

/**
 * The arguments of a call as TILL keeps them, each carried call by its own act. An act nobody registered declares nothing. Twice
 * is the same as once. Without a registry (a test of the core alone) they come back as they are.
 */
export function keptArgs(verb: string, args: unknown, depth = 0): unknown {
  if (SCHEMAS.size === 0) return args;
  const schema = SCHEMAS.get(verb);
  if (schema === undefined || depth > DEEPEST) return omitted(args, NOT_DECLARED);
  if (!isRecord(args)) return omitted(args, MISPLACED);
  return mapCarried(verb, kept(schema, args, true) as Args, (called, inner) => keptArgs(called, inner, depth + 1));
}

/** The same for arguments that are already written as JSON. A text that is no JSON comes back as it is: the trace keeps only its size. */
export function keptArgsJson(verb: string, argsJson: string): string {
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return argsJson;
  }
  return JSON.stringify(keptArgs(verb, args));
}
