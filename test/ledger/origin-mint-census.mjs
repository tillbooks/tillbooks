// @ts-nocheck
/**
 * THE ORIGIN MINT CENSUS, the generator (G24 US-G24.46, slice K6b; rulings R33, R36, R40; critic K6B-R3-M1).
 *
 * Reads `src/` through the TypeScript checker (one program over `tsconfig.json`, as `posting-door-census.mjs` does): a
 * name is resolved to its declaration through imports, renames, namespaces, re-exports and element access, so what a
 * caller names a mint counts for nothing. `bin/` (untyped, its imports are computed URLs) is read through the parser,
 * by name and by module path. The rows are `file|declaration|what`, each with its count:
 *
 *  1. THE MINTS are generated, never typed here: every exported function of `core/origin.ts` and `api/origin.ts` whose
 *     answer is a `DispatchOrigin` (the six constructors, `parseOriginRecord`, `originOf`, and any added later).
 *  2. Every CALL of one, inside the two modules too: `mint:<kind>` for a constructor (for `scheduled`, the step
 *     literal; a non-literal step is `mint:scheduled:<non-literal>`, which no allowlist entry can name),
 *     `mint:<function>` for the others.
 *  3. Every VALUE USE of one, or of `enqueueDraftedAction` (assigned to a variable, exported under another name or
 *     re-exported, passed on, put in an object, `.call`ed): `value:<function>`. An alias is thus a row where it is made.
 *  4. Every MODULE OBJECT of a module that exports one, used by anything but a property read (`O.seatOrigin`) or a
 *     literal element access (`O['seatOrigin']`): `module:<file>`. Every dynamic `import()` of such a module, whatever is
 *     read from it, and every string that names an origin module outside an import declaration (`specifier:<path>`).
 *  5. Every WRITE of an origin (an `origin` property in an object literal, or an assignment to `x.origin`), by its
 *     initializer's text: `carry:<text>`, so an origin can only be carried, never forged, outside a counted place.
 *  6. Every CAST to a type that is or carries a dispatch origin (`DispatchOrigin`, `ApiDeps`, an engine context, a
 *     `Partial` or an alias of one): `cast:<type>`; and every cast to `any` or `never` where one of them is expected:
 *     `cast:<any|never> as <type>`. A cast is how a construction gets past the compiler without naming its origin.
 *  7. Every FORGED literal: an object literal shaped like a dispatch origin, or written where one is expected, outside
 *     the constructors: `forge:<kind>`.
 *  8. Every call of `enqueueDraftedAction` outside the seam (a stored Vorschlag is a release minted ahead of time), by
 *     its `actionTool` literal (a non-literal tool is `<non-literal>`): `file:<verb>`.
 *  9. Every SQL write of `agent_action` that inserts a row or sets `payload_json`, `pin_json`, `filing_origin_json`,
 *     `action_tool` or `actor`, and every erasure-sweep declaration naming one of those columns.
 *
 * `test/ledger/origin-mint-census.test.mjs` compares with `origin-mint-census.allow.json`, and feeds the generator each
 * of these shapes as an overlay it must see.
 */
import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const SRC = `${ROOT}/src/`;
const CORE_ORIGIN = 'src/core/origin.ts';
const API_ORIGIN = 'src/api/origin.ts';
const FILER_FILE = 'src/core/agent/draftedActions.ts';
const FILER = 'enqueueDraftedAction';
const CONSTRUCTORS = new Set(['seatOrigin', 'scheduledOrigin', 'ruleOrigin', 'releaseOrigin', 'pluginOrigin', 'hostOrigin']);
const GUARDED_COLUMNS = ['payload_json', 'pin_json', 'filing_origin_json', 'action_tool', 'actor'];
/** The fields that make an object literal a dispatch origin of its kind. */
const FORGE = { seat: ['actor', 'via'], scheduled: ['step'], rule: ['ruleId'], release: ['actionId', 'authority'], plugin: ['pluginId'] };

const relOf = (fileName) => relative(ROOT, fileName).replace(/\\/g, '/');
const oneLine = (node, sf) => node.getText(sf).replace(/\s+/g, ' ');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(mjs|cjs|js)$/.test(p)) out.push(p);
  }
  return out;
}

function enclosing(node) {
  let outer = null;
  for (let p = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)) && p.name) outer = p.name.text;
    else if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) outer = p.name.text;
    else if (ts.isMethodDeclaration(p) && p.name && ts.isIdentifier(p.name)) outer = outer ?? p.name.text;
  }
  return outer ?? '(module)';
}

function sqlWrites(text) {
  const out = [];
  if (/INSERT\s+INTO\s+agent_action\b/i.test(text)) out.push('insert');
  const m = /UPDATE\s+agent_action\s+SET\s+([\s\S]*?)(?:\sWHERE\s|$)/i.exec(text);
  if (m) {
    const set = m[1];
    if (/\$\{/.test(set)) out.push('update:<dynamic column>');
    for (const c of GUARDED_COLUMNS) if (new RegExp(`\\b${c}\\s*=`).test(set)) out.push(`update:${c}`);
  }
  return out;
}

const propertyOf = (obj, name, sf) => obj.properties.find((q) => ts.isPropertyAssignment(q) && q.name.getText(sf) === name);

/** The string a literal's `kind` is written as, read through `as`, `satisfies`, `<T>`, `!` and parentheses (K6B-R4-M1). */
function kindText(kind) {
  let v = kind?.initializer;
  while (v && (ts.isAsExpression(v) || ts.isSatisfiesExpression(v) || ts.isTypeAssertionExpression(v) || ts.isParenthesizedExpression(v) || ts.isNonNullExpression(v))) v = v.expression;
  return v && ts.isStringLiteralLike(v) ? v.text : undefined;
}

/** The rows that need no types: the SQL writes, the erasure sweeps, a literal shaped like an origin. */
function untypedRows(n, sf, rel, add) {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) {
    for (const w of sqlWrites(n.getText(sf))) add(n, `agent_action:${w}`);
    // An origin module named anywhere but in an import or export declaration: a computed import, a `require`.
    if (!ts.isTemplateExpression(n) && /(^|\/)origin\.(js|ts)$|\/origin$/.test(n.text) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent) && !ts.isTypeNode(n.parent)) add(n, `specifier:${n.text}`);
  }
  if (!ts.isObjectLiteralExpression(n)) return;
  const kind = propertyOf(n, 'kind', sf);
  const names = new Set(n.properties.map((q) => q.name?.getText(sf)));
  if (rel !== CORE_ORIGIN && FORGE[kindText(kind)]?.every((f) => names.has(f))) add(n, `forge:${kindText(kind)}`);
  const t = propertyOf(n, 'table', sf);
  const c = propertyOf(n, 'column', sf);
  if (t && c && ts.isStringLiteral(t.initializer) && t.initializer.text === 'agent_action' && ts.isStringLiteral(c.initializer) && GUARDED_COLUMNS.includes(c.initializer.text)) {
    // The store's additive-column list widens a file; it writes no row.
    if (rel !== 'src/core/store/schema.ts') add(n, `agent_action:sweep:${c.initializer.text}`);
  }
}

/** Whether an identifier sits where a use is no use: a declaration's own name, an import specifier, a type. */
function notAUse(id) {
  const p = id.parent;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  if ((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isMethodDeclaration(p) || ts.isParameter(p)) && p.name === id) return true;
  for (let q = p; q; q = q.parent) {
    if (ts.isTypeNode(q) || ts.isTypeAliasDeclaration(q) || ts.isInterfaceDeclaration(q)) return !ts.isExpressionWithTypeArguments(q);
    if (ts.isExpression(q) || ts.isStatement(q) || ts.isSourceFile(q)) break;
  }
  return false;
}

const literalKey = (arg) => arg !== undefined && ts.isStringLiteralLike(arg);

/** The expression a reference is called as (through parentheses and `!`), or undefined when it is not called. */
function callOf(n) {
  let c = n;
  while (c.parent && (ts.isParenthesizedExpression(c.parent) || ts.isNonNullExpression(c.parent))) c = c.parent;
  return c.parent && ts.isCallExpression(c.parent) && c.parent.expression === c ? c.parent : undefined;
}

function parsedConfig() {
  const read = ts.readConfigFile(`${ROOT}/tsconfig.json`, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  return { fileNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } };
}

/** The program over the tree; `overlay` adds or replaces files and reuses every parsed file of `old`. */
function program(overlay, old) {
  const { fileNames, options } = parsedConfig();
  if (overlay === undefined) return ts.createProgram(fileNames, options);
  const extra = new Map(Object.entries(overlay).map(([rel, text]) => [`${ROOT}/${rel}`, text]));
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, ...rest) => (extra.has(name) ? ts.createSourceFile(name, extra.get(name), lang, true) : (old.getSourceFile(name) ?? getSourceFile(name, lang, ...rest)));
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => extra.has(name) || fileExists(name);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => extra.get(name) ?? readFile(name);
  return ts.createProgram([...new Set([...fileNames, ...extra.keys()])], options, host);
}

/** The rows of `files` (every source file of `src/`, or an overlay's), and the generated set of mints. */
function typedRows(prog, files) {
  const checker = prog.getTypeChecker();
  const rows = [];
  const exportsOf = (rel) => {
    const sf = prog.getSourceFile(`${ROOT}/${rel}`);
    return new Map(checker.getExportsOfModule(checker.getSymbolAtLocation(sf)).map((s) => [s.name, s]));
  };
  const core = exportsOf(CORE_ORIGIN);
  const origin = checker.getDeclaredTypeOfSymbol(core.get('DispatchOrigin'));
  const loose = ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
  /** Whether a type is a dispatch origin (or one of its kinds), `null` and `undefined` aside. */
  const isOrigin = (type) => {
    if (type === undefined) return false;
    const t = checker.getNonNullableType(type);
    return (t.flags & loose) === 0 && (t === origin || checker.isTypeAssignableTo(t, origin));
  };
  /** Whether a type is one, or an object that carries one as `origin` (`ApiDeps`, an engine context, a `Partial`). */
  const bearsOrigin = (type) => {
    if (type === undefined) return false;
    if (isOrigin(type)) return true;
    const t = checker.getNonNullableType(type);
    if ((t.flags & loose) !== 0) return false;
    const p = checker.getPropertyOfType(t, 'origin');
    return p !== undefined && isOrigin(checker.getTypeOfSymbol(p));
  };

  // 1. The mints, generated from the two modules; and the one filer.
  const targets = new Map(); // declaration -> function name
  const mints = [];
  for (const [name, symbol] of [...core, ...exportsOf(API_ORIGIN)]) {
    const s = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    if ((s.flags & ts.SymbolFlags.Value) === 0) continue;
    const answers = checker.getTypeOfSymbol(s).getCallSignatures().some((g) => isOrigin(checker.getReturnTypeOfSignature(g)));
    if (!answers || mints.includes(name)) continue;
    mints.push(name);
    for (const d of s.declarations) targets.set(d, name);
  }
  for (const d of exportsOf(FILER_FILE).get(FILER).declarations) targets.set(d, FILER);

  const resolved = (symbol) => (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  const targetOf = (symbol) => {
    for (const d of resolved(symbol)?.declarations ?? []) if (targets.has(d)) return targets.get(d);
    return undefined;
  };
  /** The `src/` file a module symbol names when that module exports a mint or the filer (directly or re-exported). */
  const moduleNames = new Map();
  const mintingModule = (symbol) => {
    const m = resolved(symbol);
    const sf = m?.declarations?.[0];
    if (sf === undefined || !ts.isSourceFile(sf) || !sf.fileName.startsWith(SRC)) return undefined;
    if (!moduleNames.has(m)) moduleNames.set(m, checker.getExportsOfModule(m).some((e) => targetOf(e) !== undefined) ? relOf(sf.fileName) : undefined);
    return moduleNames.get(m);
  };

  for (const sf of files) {
    const rel = relOf(sf.fileName);
    const add = (n, what) => rows.push({ file: rel, key: `${rel}|${enclosing(n)}|${what}` });
    /** One reference `n` to the target `name`; `callee` is the expression a call would have as its callee. */
    const reference = (n, callee, name) => {
      const call = callOf(callee);
      if (call === undefined) {
        add(n, `value:${name}`);
      } else if (name === FILER) {
        // The seam's own filing of a governed call is a row of `agent-gate.ts`; the filer's module only declares it.
        if (rel === FILER_FILE) return;
        const obj = call.arguments[1];
        const tool = obj !== undefined && ts.isObjectLiteralExpression(obj) ? propertyOf(obj, 'actionTool', sf) : undefined;
        add(n, `file:${tool !== undefined && ts.isStringLiteral(tool.initializer) ? tool.initializer.text : '<non-literal>'}`);
      } else if (name === 'scheduledOrigin') {
        const a = call.arguments[0];
        add(n, `mint:scheduled:${a !== undefined && ts.isStringLiteral(a) ? a.text : '<non-literal>'}`);
      } else {
        add(n, `mint:${CONSTRUCTORS.has(name) ? name.replace('Origin', '') : name}`);
      }
    };
    const visit = (n) => {
      untypedRows(n, sf, rel, add);
      // 2. and 3. a name that resolves to a mint, however it is spelled here.
      if (ts.isIdentifier(n) && !notAUse(n)) {
        const p = n.parent;
        if (ts.isExportSpecifier(p)) {
          // `export { seatOrigin as x }` and `export { seatOrigin } from`: one row, on the name it exports.
          const name = p.name === n ? targetOf(checker.getSymbolAtLocation(p.name)) : undefined;
          if (name !== undefined) add(n, `value:${name}`);
        } else if (ts.isBindingElement(p) && p.name === n) {
          // `const { seatOrigin } = holder`: the property the pattern reads, not the variable it declares.
          const name = p.propertyName === undefined ? targetOf(checker.getTypeAtLocation(p.parent).getProperty(n.text)) : undefined;
          if (name !== undefined) add(n, `value:${name}`);
        } else {
          const name = targetOf(ts.isShorthandPropertyAssignment(p) && p.name === n ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(n));
          if (name !== undefined) reference(n, ts.isPropertyAccessExpression(p) && p.name === n ? p : n, name);
        }
        // 4. a namespace of a minting module, used as a value.
        const file = ts.isPropertyAccessExpression(p) && p.expression === n ? undefined : ts.isElementAccessExpression(p) && p.expression === n && literalKey(p.argumentExpression) ? undefined : mintingModule(checker.getSymbolAtLocation(n));
        if (file !== undefined) add(n, `module:${file}`);
      }
      if (ts.isElementAccessExpression(n) && literalKey(n.argumentExpression)) {
        const name = targetOf(checker.getTypeAtLocation(n.expression).getProperty(n.argumentExpression.text));
        if (name !== undefined) reference(n, n, name);
      }
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] !== undefined) {
        const file = mintingModule(checker.getSymbolAtLocation(n.arguments[0]));
        if (file !== undefined) add(n, `module:${file}`);
      }
      if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined && (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause))) {
        const file = mintingModule(checker.getSymbolAtLocation(n.moduleSpecifier));
        if (file !== undefined) add(n, `module:${file}`);
      }
      // 5. the writes.
      if (ts.isPropertyAssignment(n) && n.name.getText(sf) === 'origin') {
        const holder = checker.getContextualType(n.parent);
        const mintsHere = (function has(q) {
          return (ts.isIdentifier(q) && targetOf(checker.getSymbolAtLocation(q)) !== undefined) || ts.forEachChild(q, has) === true;
        })(n.initializer);
        if (mintsHere || isOrigin(checker.getTypeAtLocation(n.initializer)) || (holder !== undefined && bearsOrigin(holder))) add(n, `carry:${oneLine(n.initializer, sf)}`);
      }
      if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'origin' && (isOrigin(checker.getTypeAtLocation(n.name)) || bearsOrigin(checker.getContextualType(n.parent)))) add(n, 'carry:origin');
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const l = n.left;
        const key = ts.isPropertyAccessExpression(l) ? l.name.text : ts.isElementAccessExpression(l) && literalKey(l.argumentExpression) ? l.argumentExpression.text : undefined;
        if (key === 'origin' && isOrigin(checker.getTypeAtLocation(l))) add(n, `carry:${oneLine(n.right, sf)}`);
      }
      // 6. the casts.
      if ((ts.isAsExpression(n) && !ts.isConstTypeReference(n.type)) || ts.isTypeAssertionExpression(n)) {
        const to = checker.getTypeFromTypeNode(n.type);
        if (bearsOrigin(to)) add(n, `cast:${oneLine(n.type, sf)}`);
        else if ((to.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) !== 0) {
          const wanted = checker.getContextualType(n);
          if (wanted !== undefined && bearsOrigin(wanted)) add(n, `cast:${oneLine(n.type, sf)} as ${checker.typeToString(wanted)}`);
        }
      }
      // 7. a literal written where an origin is expected.
      if (ts.isObjectLiteralExpression(n) && rel !== CORE_ORIGIN) {
        const wanted = checker.getContextualType(n);
        const kind = propertyOf(n, 'kind', sf);
        const byShape = FORGE[kindText(kind)]?.every((f) => n.properties.some((q) => q.name?.getText(sf) === f));
        if (wanted !== undefined && isOrigin(wanted) && !byShape) add(n, `forge:${kindText(kind) ?? '<non-literal>'}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { rows, mints };
}

/** `bin/` (`texts`: path to text): untyped, so every spelling of a mint's name and every path of an origin module is a row. */
function binRows(mints, texts) {
  const rows = [];
  for (const [rel, text] of Object.entries(texts)) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const add = (n, what) => rows.push({ file: rel, key: `${rel}|${enclosing(n)}|${what}` });
    const visit = (n) => {
      untypedRows(n, sf, rel, add);
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && (mints.includes(n.text) || n.text === FILER)) add(n, `value:${n.text}`);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return rows;
}

const tally = (rows) => {
  const counts = new Map();
  for (const r of rows) counts.set(r.key, (counts.get(r.key) ?? 0) + 1);
  return [...counts].map(([key, count]) => ({ key, count })).sort((a, b) => (a.key < b.key ? -1 : 1));
};

let base = null;
function baseline() {
  if (base !== null) return base;
  const prog = program();
  const files = prog.getSourceFiles().filter((sf) => sf.fileName.startsWith(SRC) && !sf.isDeclarationFile);
  const { rows, mints } = typedRows(prog, files);
  const bin = Object.fromEntries(walk(join(ROOT, 'bin')).map((file) => [relOf(file), readFileSync(file, 'utf8')]));
  base = { prog, mints, rows: [...rows, ...binRows(mints, bin)] };
  return base;
}

/** The generated mints: every exported function of the two origin modules that answers a `DispatchOrigin`. */
export function originMints() {
  return [...baseline().mints];
}

/**
 * The census rows: `{ key: 'file|declaration|what', count }`, sorted by key. `overlay` (the self-test and the critic's
 * probes only) adds or replaces files of `src/` or `bin/`, keyed by their path from the repository root: their rows are
 * read under the changed program, every other file keeps the rows of the tree.
 */
export function originCensus(overlay) {
  const { prog, rows, mints } = baseline();
  if (overlay === undefined) return tally(rows);
  const inBin = ([rel]) => rel.startsWith('bin/');
  const src = Object.fromEntries(Object.entries(overlay).filter((e) => !inBin(e)));
  const changed = program(src, prog);
  const files = Object.keys(src).map((rel) => changed.getSourceFile(`${ROOT}/${rel}`));
  return tally([...rows.filter((r) => !(r.file in overlay)), ...typedRows(changed, files).rows, ...binRows(mints, Object.fromEntries(Object.entries(overlay).filter(inBin)))]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const r of originCensus()) process.stdout.write(`${r.count}\t${r.key}\n`);
}
