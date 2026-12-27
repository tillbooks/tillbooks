// @ts-nocheck
/**
 * THE SCHEMA SURVEY BELOW THE TOP LEVEL. A field inside a line or a nested object that the verb's schema does not
 * declare is REFUSED by default (`mcp.unknown_nested_fields`), so a schema that forgets a field its own engine reads,
 * or that the Studio sends, turns a good call away. Three readings keep that from happening:
 *
 *  - `nestedScenarioGaps`: what the conformance scenarios send;
 *  - `engineGaps`: the TypeScript type each verb hands its engine, compared with its schema, field by field;
 *  - `studioNestedGaps`: the TypeScript type of every `client.call('<verb>', input)` in the Studio, compared with the
 *    schema. Read by type and not by name, so a line built three functions away is read too.
 *
 * And `openObjects`: every nested object without declared fields, which the check cannot look into.
 *
 * A helper module, not a suite: `schema-survey.test.mjs` asserts on it.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ACTIONS } from '../../dist/api/registry.js';
import { unknownNestedFields } from '../../dist/api/input-boundary.js';
import { SCENARIOS, READ_SCENARIOS, fixture } from './conformance-contract.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ts = createRequire(import.meta.url)('typescript');
const VERBS = new Map(ACTIONS.map((a) => [a.name, a]));
const DEPTH = 7;

/** Every nested key a conformance scenario sends that the schema does not declare. */
export function nestedScenarioGaps() {
  const gaps = new Set();
  for (const action of ACTIONS) {
    const scenario = action.kind === 'write' ? SCENARIOS[action.name] : READ_SCENARIOS[action.name];
    if (scenario === undefined) continue;
    const fx = fixture();
    try {
      const answered = scenario(fx);
      for (const input of Array.isArray(answered) ? answered : [answered]) {
        if (typeof input !== 'object' || input === null) continue;
        for (const { field } of unknownNestedFields(action.inputSchema, input)) gaps.add(`${action.name} ${field}`);
      }
    } finally {
      fx.deps.store.close();
    }
  }
  return [...gaps].sort();
}

const typesOf = (spec) => [].concat(spec.type ?? []);

/** `verb path` of every nested object, or list of unknown items, whose fields the schema does not declare. */
export function openObjects() {
  const out = [];
  const visit = (verb, spec, path) => {
    if (typeof spec !== 'object' || spec === null) return;
    const open = spec.properties === undefined || spec.additionalProperties === true;
    if (path !== '' && typesOf(spec).includes('object') && open) out.push(`${verb} ${path}`);
    if (typesOf(spec).includes('array') && spec.items === undefined) out.push(`${verb} ${path}[]`);
    for (const [name, child] of Object.entries(spec.properties ?? {})) visit(verb, child, path === '' ? name : `${path}.${name}`);
    if (spec.items !== undefined) visit(verb, spec.items, `${path}[]`);
  };
  for (const action of ACTIONS) visit(action.name, action.inputSchema, '');
  return out.sort();
}

function programOf(configPath, dir, keep = () => true) {
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dir);
  return ts.createProgram(config.fileNames.filter(keep), { ...config.options, noEmit: true });
}

/** A schema that names the fields of a nested object, itself or in its items: the check refuses any other field there. */
const closed = (spec) => spec?.properties !== undefined ? spec.additionalProperties !== true : spec?.items !== undefined && closed(spec.items);
const says = (checker, type) => (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) === 0 && !(checker.getIndexInfosOfType(type).length > 0 && checker.getPropertiesOfType(type).length === 0 && !checker.isArrayType(type));

/**
 * The nested fields `type` names and `spec` does not, reported as `verb path`. A symbol key never reaches a door.
 * `seen(at, told)` hears of every closed nested object, and whether the type says which fields it has: `unknown` and
 * `Record<string, unknown>` say nothing, so there the comparison is blind.
 */
function compare(checker, verb, spec, type, path, put, seen = () => {}, depth = 0) {
  if (spec === undefined || depth > DEPTH) return;
  const bare = checker.getNonNullableType(type);
  if (path !== '' && closed(spec)) seen(`${verb} ${path}`, (bare.isUnion() ? bare.types : [bare]).every((part) => says(checker, part)));
  for (const part of bare.isUnion() ? bare.types : [bare]) {
    if (checker.isArrayType(part) || checker.isTupleType(part)) {
      const item = checker.getTypeArguments(part)[0];
      if (item !== undefined && spec.items !== undefined) compare(checker, verb, spec.items, item, `${path}[]`, put, seen, depth + 1);
      continue;
    }
    const isObject = (part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0;
    if (!isObject || (spec.properties === undefined && path !== '') || (path !== '' && spec.additionalProperties === true)) continue;
    for (const symbol of checker.getPropertiesOfType(part)) {
      if (symbol.name.startsWith('__@')) continue;
      const child = checker.getTypeOfSymbol(symbol);
      if ((child.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Never)) !== 0) continue;
      const at = path === '' ? symbol.name : `${path}.${symbol.name}`;
      const declared = spec.properties?.[symbol.name];
      if (declared !== undefined) compare(checker, verb, declared, child, at, put, seen, depth + 1);
      else if (path !== '') put(`${verb} ${at}`);
    }
  }
}

const unwrap = (node) => {
  let e = node;
  while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
};
/** `input` is the whole input (''), `input.x` / `input['x']` its field x; anything else is null. */
const inputPath = (node, name) => {
  const e = unwrap(node);
  if (ts.isIdentifier(e)) return e.text === name ? '' : null;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name && ts.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
  return null;
};

/**
 * What each verb's engine reads and its schema does not declare. The type is the one the handler casts its input to
 * (`as(input)`, `input as X`) or, where it casts to `never`, the engine parameter's own. `verbs` is how many handlers
 * gave a type, so a reader that finds none cannot pass. `blind` is every closed nested object no engine type speaks of:
 * a field its engine reads there is invisible to the comparison and would be refused.
 */
export function engineGaps() {
  const program = programOf(join(ROOT, 'tsconfig.json'), ROOT);
  const checker = program.getTypeChecker();
  const gaps = new Set();
  const read = new Set();
  const told = new Set();
  const judge = (verb, path, type) => {
    if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) return;
    read.add(verb);
    const seen = (at, speaks) => speaks && told.add(at);
    const schema = VERBS.get(verb).inputSchema;
    compare(checker, verb, path === '' ? schema : schema.properties[path], type, path, (gap) => gaps.add(gap), seen);
  };
  const handler = (verb, fn) => {
    const name = fn.parameters.map((p) => p.name.getText()).find((n) => /input/i.test(n));
    if (name === undefined) return;
    const visit = (node) => {
      if (ts.isAsExpression(node)) {
        const path = inputPath(node.expression, name);
        if (path !== null) judge(verb, path, checker.getTypeAtLocation(node));
      }
      if (ts.isCallExpression(node)) {
        const cast = node.arguments.length === 1 && inputPath(node.arguments[0], name) === '';
        if (cast) judge(verb, '', checker.getTypeAtLocation(node));
        const parameters = checker.getResolvedSignature(node)?.parameters ?? [];
        node.arguments.forEach((argument, i) => {
          const path = inputPath(argument, name);
          if (path !== null && parameters[i] !== undefined && !cast) judge(verb, path, checker.getTypeOfSymbolAtLocation(parameters[i], node));
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
  };
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.includes('/src/api/')) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments[0] !== undefined && ts.isStringLiteral(node.arguments[0]) && VERBS.has(node.arguments[0].text)) {
        const fn = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        if (fn !== undefined) handler(node.arguments[0].text, fn);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  const blind = [];
  for (const action of ACTIONS) {
    const visit = (spec, path) => {
      if (typeof spec !== 'object' || spec === null) return;
      const at = `${action.name} ${path}`;
      if (path !== '' && spec.properties !== undefined && closed(spec) && !told.has(at)) return void blind.push(at);
      for (const [name, child] of Object.entries(spec.properties ?? {})) visit(child, path === '' ? name : `${path}.${name}`);
      if (spec.items !== undefined) visit(spec.items, `${path}[]`);
    };
    visit(action.inputSchema, '');
  }
  return { gaps: [...gaps].sort(), verbs: read.size, blind: blind.sort() };
}

/** What the Studio sends inside a line or an object, by type, and how many call sites were read. */
export function studioNestedGaps() {
  const app = join(ROOT, 'app');
  const program = programOf(join(app, 'tsconfig.json'), app, (f) => !/\.test\./.test(f));
  const checker = program.getTypeChecker();
  const gaps = new Map();
  let sites = 0;
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(join(app, 'src'))) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[0]) && VERBS.has(node.arguments[0].text)) {
        sites += 1;
        const verb = node.arguments[0].text;
        const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        compare(checker, verb, VERBS.get(verb).inputSchema, checker.getTypeAtLocation(node.arguments[1]), '', (gap) =>
          gaps.set(gap, `${file.fileName.slice(ROOT.length)}:${line}`),
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { gaps: [...gaps].map(([gap, where]) => `${gap} (${where})`).sort(), sites };
}
