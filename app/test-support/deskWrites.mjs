/**
 * Finds the writes of a page in its code, and which of them go past its desk (`src/lib/desk.ts`). It follows every relative
 * import from the page's entry, so a part shared with other pages is looked at too. Any page with a desk can take it.
 *
 * A write is a call that names a verb the engine calls a write. It goes over the desk when what it calls was HANDED to the act
 * (`act: ({ send }) => send('lot_set_status', ...)`): a parameter named `write` or `send`, whose type only a desk can make. A
 * question asked first (`dryRun: true`) writes nothing. A call whose verb is not written out cannot be judged, so it is found as well
 * (`?`), and so is the name of a write that stands anywhere but at its call: in a constant, a list, a table of verbs. To compare a verb with it writes nothing.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import ts from 'typescript';

const HANDED = new Set(['write', 'send']);
const isFile = (path) => existsSync(path) && statSync(path).isFile();
const found = (from, name) => ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map((end) => resolve(dirname(from), name) + end).find((path) => isFile(path) && /\.tsx?$/.test(path));

/** Every verb this argument can be: a name, or one of two behind a question mark. Null when the code does not say. */
function verbsOf(arg) {
  if (arg === undefined) return null;
  if (ts.isStringLiteralLike(arg)) return [arg.text];
  if (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg)) return verbsOf(arg.expression);
  if (!ts.isConditionalExpression(arg)) return null;
  const both = [verbsOf(arg.whenTrue), verbsOf(arg.whenFalse)];
  return both.includes(null) ? null : both.flat();
}
const names = (binding, name) => (ts.isIdentifier(binding) ? binding.text === name : binding.elements.some((e) => ts.isBindingElement(e) && names(e.name, name)));
/** The act itself (`act:`, `undo:`, `store:`, `Act['act']`), or whoever is handed the desk's own `Write` by it. */
const byTheDesk = (fn, param) =>
  /\bWrites?\b/.test(param.type?.getText() ?? '') ||
  (ts.isPropertyAssignment(fn.parent) && ['act', 'undo', 'store'].includes(fn.parent.name.getText())) ||
  (ts.isVariableDeclaration(fn.parent) && fn.parent.type?.getText() === "Act['act']");
/** The nearest place that names it is a parameter from the desk: it was handed in, not made here. */
function handed(callee) {
  if (!ts.isIdentifier(callee) || !HANDED.has(callee.text)) return false;
  for (let at = callee.parent; at !== undefined; at = at.parent) {
    const param = ts.isFunctionLike(at) ? at.parameters.find((p) => names(p.name, callee.text)) : undefined;
    if (param !== undefined) return byTheDesk(at, param);
    const made = (ts.isBlock(at) || ts.isSourceFile(at)) && at.statements.some((s) => (ts.isVariableStatement(s) ? s.declarationList.declarations.some((d) => names(d.name, callee.text)) : ts.isFunctionDeclaration(s) && s.name?.text === callee.text));
    if (made) return false;
  }
  return false;
}
/** Named to a helper that was handed the desk's way to write beside it: `book({ write, send }, { verb: 'inventory_adjust' })`. */
function passedOn(node) {
  const row = ts.isPropertyAssignment(node.parent) && node.parent.name.getText() === 'verb' ? node.parent.parent : undefined;
  const call = row?.parent;
  if (call === undefined || !ts.isCallExpression(call)) return false;
  return call.arguments.some((a) => ts.isObjectLiteralExpression(a) && a.properties.some((p) => (ts.isShorthandPropertyAssignment(p) && handed(p.name)) || (ts.isPropertyAssignment(p) && HANDED.has(p.name.getText()) && ts.isIdentifier(p.initializer))));
}
const dry = (input) => input !== undefined && ts.isObjectLiteralExpression(input) && input.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'dryRun' && p.initializer.kind === ts.SyntaxKind.TrueKeyword);

/** The calls of one file: `over` the desk, or `beside` it. `write` says whether the engine calls a verb a write. */
export function writesIn(text, file, write) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = { over: [], beside: [] };
  const judged = new Set();
  const said = (arg) => {
    if (ts.isStringLiteralLike(arg)) judged.add(arg);
    else ts.forEachChild(arg, said);
  };
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && !judged.has(node) && !ts.isLiteralTypeNode(node.parent) && !ts.isBinaryExpression(node.parent) && write(node.text)) out[passedOn(node) ? 'over' : 'beside'].push(node.text);
    if (ts.isCallExpression(node)) {
      const [first, input] = node.arguments;
      const verbs = verbsOf(first);
      const wrote = verbs?.filter(write) ?? [];
      if (wrote.length > 0) said(first);
      if (verbs === null && handed(node.expression)) out.beside.push('?');
      if (wrote.length > 0 && !dry(input)) out[handed(node.expression) ? 'over' : 'beside'].push(...wrote);
      const asks = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text === 'call' && /client$/i.test(node.expression.expression.getText()) : ts.isIdentifier(node.expression) && node.expression.text === 'call';
      if (asks && verbs === null) out.beside.push('?');
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'call' && /client$/i.test(node.expression.getText()) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) out.beside.push('?');
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** What a file brings in and runs. An import of types alone brings nothing. */
function importsOf(text, file) {
  const out = [];
  const visit = (node) => {
    const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
    const named = clause?.namedBindings;
    const types = clause !== undefined && (clause.isTypeOnly || (clause.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)));
    const from = ts.isImportDeclaration(node) ? !types : ts.isExportDeclaration(node) ? !node.isTypeOnly : false;
    if (from && node.moduleSpecifier !== undefined) out.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) out.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return out;
}

/** Every write of the page at `entry`, by file (relative to `root`). `door` is the desk's own file. */
export function deskWrites({ entry, root, door, write }) {
  const seen = new Set();
  const over = {};
  const beside = {};
  const open = [resolve(entry)];
  for (let file = open.pop(); file !== undefined; file = open.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const name of importsOf(text, file)) {
      const next = name.startsWith('.') ? found(file, name) : undefined;
      if (next !== undefined && !relative(root, next).startsWith('..')) open.push(next);
    }
    if (file === resolve(door)) continue;
    const at = relative(root, file);
    const its = writesIn(text, file, write);
    if (its.over.length > 0) over[at] = [...new Set(its.over)].sort();
    if (its.beside.length > 0) beside[at] = [...new Set(its.beside)].sort();
  }
  return { files: seen.size, over, beside };
}
