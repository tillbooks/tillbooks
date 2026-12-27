// The Studio's tables, found in the source (D311: every table sorts, filters and lets a person set its widths).
//
// One reader for the census (`scripts/tables-census.mjs`, which writes `docs/ux/tables-census.md`) and the guard
// (`test/style/tables-everywhere.test.mjs`). It parses every Studio component with the TypeScript compiler and reports:
//
//   datatable   a `<DataTable>` or `<ListRows>` (the shared table), with what its props say it offers
//   table       an own `<table>` element
//   aria-table  an own `role="table"`, `role="grid"` or `role="treegrid"` drawn with divs
//   lines       a `<BzGrid>` (the shared bank and Pendenzen line list)
//   rows        a list whose row is drawn by hand with `ROW_CELLS` or more parts side by side (`<li>` or `<div>`
//               inside a `.map`): a table in all but name
//
// AN ID survives edits above it: `<file under surfaces or components>#<component>:<kind>:<n>`, n counting within the
// component. Tests, the shared table itself and the pickers' popups are not read.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

/** A mapped row with this many parts side by side is a table drawn by hand. */
export const ROW_CELLS = 4;

/** The shared parts themselves: they ARE the table, or a popup that is no list of records. */
export const SHARED = new Set([
  'components/DataTable.tsx',
  'components/TableList/PhoneRows.tsx',
  'components/DateCalendar.tsx',
  'components/Select.tsx',
  'components/AccountCombobox.tsx',
  'components/Buchungszeile/Buchungszeile.tsx',
  'components/Buchungszeile/BzBooking.tsx',
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, entry.name);
    if (entry.isDirectory()) walk(at, out);
    else if (entry.name.endsWith('.tsx') && !/\.(test|spec|stories)\.tsx$/.test(entry.name) && !/critic-probe/.test(entry.name)) out.push(at);
  }
  return out;
}

const tagOf = (node) => (ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName).getText();
const attrsOf = (node) => (ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes).properties;

function attr(node, name) {
  const found = attrsOf(node).find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
  if (found === undefined) return undefined;
  const init = found.initializer;
  if (init === undefined) return 'true';
  if (ts.isStringLiteral(init)) return init.text;
  return init.expression?.getText() ?? '';
}

/** The nearest function with a name of its own that starts like a component or a hook. */
function componentOf(node) {
  let best = null;
  for (let at = node.parent; at !== undefined; at = at.parent) {
    let name;
    if (ts.isFunctionDeclaration(at)) name = at.name?.text;
    else if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isVariableDeclaration(at.parent)) name = at.parent.name.getText();
    if (name !== undefined && /^[A-Z]|^use[A-Z]/.test(name)) best = name;
  }
  return best ?? '(module)';
}

/** The parts of a row that stand side by side: its own JSX children, a wrapping button or link looked through. */
function cellsOf(row) {
  const kids = (el) =>
    (ts.isJsxElement(el) ? [...el.children] : []).filter((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || (ts.isJsxExpression(c) && c.expression !== undefined));
  const own = kids(row);
  if (own.length === 1 && ts.isJsxElement(own[0])) return Math.max(1, kids(own[0]).length);
  return own.length;
}

/** The first JSX element a function returns. */
function returnedOf(fn) {
  let found = null;
  const take = (e) => {
    let at = e;
    while (at !== undefined && ts.isParenthesizedExpression(at)) at = at.expression;
    if (at !== undefined && (ts.isJsxElement(at) || ts.isJsxSelfClosingElement(at)) && found === null) found = at;
  };
  if (fn.body === undefined) return null;
  if (ts.isBlock(fn.body)) {
    const visit = (n) => {
      if (n !== fn.body && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) return;
      if (ts.isReturnStatement(n) && n.expression !== undefined) take(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
  } else take(fn.body);
  return found;
}

/** Every named function of the file, so a row drawn by a helper (`rows.map(row)`, `<TaskRow />`) is read too. */
function functionsOf(source) {
  const out = new Map();
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name !== undefined) out.set(n.name.text, n);
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) out.set(n.name.getText(), n.initializer);
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

function rowOfMap(call, functions) {
  let fn = call.arguments[0];
  if (fn !== undefined && ts.isIdentifier(fn)) fn = functions.get(fn.text);
  if (fn === undefined || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn))) return null;
  let row = returnedOf(fn);
  // A row that is a component of this file, or one wrapped in it: look at what the component draws.
  for (let hop = 0; hop < 2 && row !== null && functions.has(tagOf(row)); hop += 1) row = returnedOf(functions.get(tagOf(row)));
  return row;
}

/** The words a caption shows: the message key or the text. */
function wordsOf(expr) {
  if (expr === undefined) return '';
  const m = expr.match(/t\(\s*['"`]([^'"`]+)['"`]/);
  return m !== null ? m[1] : expr.replace(/\s+/g, ' ').slice(0, 60);
}

/** Read one file's tables. */
export function scanSource(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out = [];
  const counts = new Map();
  const functions = functionsOf(source);
  const add = (node, kind, facts) => {
    const component = componentOf(node);
    const at = `${component}:${kind}`;
    const n = (counts.get(at) ?? 0) + 1;
    counts.set(at, n);
    out.push({ id: `${file}#${component}:${kind}:${n}`, file, component, kind, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, ...facts });
  };
  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = tagOf(node);
      const role = attr(node, 'role');
      // `ListRows` is the same table, on two lines a row where a phone draws it (US-G00.17).
      if (tag === 'DataTable' || tag === 'ListRows') {
        const list = attr(node, 'list') !== undefined;
        add(node, 'datatable', {
          caption: wordsOf(attr(node, 'caption')),
          list,
          head: list || attr(node, 'headerFilter') !== undefined,
          sort: list || attr(node, 'headerFilter') !== undefined || attr(node, 'onSortChange') !== undefined,
          columns: list,
          rows: attr(node, 'rows') ?? '',
          footer: attr(node, 'footer') !== undefined,
          selection: attr(node, 'selection') !== undefined,
          groups: attr(node, 'groups') !== undefined,
          expand: attr(node, 'expand') !== undefined,
          opens: attr(node, 'onRowClick') !== undefined || attr(node, 'rowHref') !== undefined,
          exempt: attr(node, 'plain'),
        });
      } else if (tag === 'table') add(node, 'table', { caption: wordsOf(attr(node, 'aria-label')), head: false, sort: false });
      else if (tag === 'BzGrid') add(node, 'lines', { caption: '', head: /HeaderFilterHead/.test(text), sort: /HeaderFilterHead/.test(text) });
      else if (role === 'table' || role === 'grid' || role === 'treegrid') add(node, 'aria-table', { caption: wordsOf(attr(node, 'aria-label')), head: false, sort: false });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'map') {
      const row = rowOfMap(node, functions);
      if (row !== null) {
        const tag = tagOf(row);
        const cells = cellsOf(row);
        if ((tag === 'li' || tag === 'div') && attr(row, 'role') !== 'row' && cells >= ROW_CELLS) {
          add(node, 'rows', { caption: attr(row, 'className')?.replace(/[`'"]/g, '').split(' ')[0] ?? '', cells, head: false, sort: false });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Every table of the Studio, sorted by file. */
export function scanTables(repo) {
  const src = join(repo, 'app', 'src');
  const out = [];
  for (const at of walk(src).sort()) {
    const name = relative(src, at).split(sep).join('/');
    if (SHARED.has(name)) continue;
    out.push(...scanSource(name, readFileSync(at, 'utf8')));
  }
  return out;
}

/** The register file a table belongs to: its surface folder, else `components`. */
export function moduleOf(file) {
  const parts = file.split('/');
  return parts[0] === 'surfaces' && parts.length > 2 ? parts[1] : parts[0];
}
