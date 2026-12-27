// @ts-nocheck
/**
 * THE CALLER CENSUS AT CALL-SITE GRAIN, the generator (G24 US-G24.46, slice K6b; K9-4, K6b-3; round 5 K6b-R5-1).
 *
 * Reads `src/` through the TypeScript checker (one program over `tsconfig.json`): a call is a call in the syntax tree,
 * and its callee is resolved to its declaration through imports, renames and the barrel, so a name in a comment or a
 * string counts for nothing and a call through `ledger/index.ts` is a call of the same function. Nothing below is a
 * typed list of posters; every set is generated:
 *
 *  1. THE PRIMITIVES: `postEntryUnder` and every function of `ledger/postEntry.ts` and `ledger/innerPosting.ts` that
 *     calls one (the fixed point), so a new wrapper in those two files joins by itself.
 *  2. THE WRAPPERS: over the declarations of the files that hold a primitive call outside the two primitive files and
 *     the door, the fixed point of "holds a call of a primitive, or calls a declaration already in the set", followed
 *     through calls inside one file and between those files; the exported members are the wrappers.
 *  3. THE ROWS: every call in `src/` of a primitive or a wrapper, outside the two primitive files and the door's
 *     hand-over (the one declaration `handOver` of `door.ts`, never the rest of the file: critic K6B-M2), as
 *     `file|declaration|callee` with its count. The declaration is the outermost named function or
 *     `const` around the call; a call inside a class is named `Class.method`; a handler written inside an actions
 *     array (a call whose first argument is a registered verb's name, or an object literal whose `name` is one) is
 *     named by its verb.
 *  4. VALUE USES: a primitive or a wrapper referenced anywhere but as a callee, an import or export specifier or a
 *     type query (assigned, passed as an argument, put in an object) is a row `file|declaration|value:<name>`, which
 *     no allowlist entry may carry, so a poster cannot reach a primitive through an alias. An element access with a
 *     literal key (`L['postEntry']`, `(await import(...))['postEntry']`) resolves like a property access (critic
 *     K6B-M1). A MODULE OBJECT of `src/` (a namespace import, an `import()` result, a const or `.then` parameter that
 *     holds one) may only be read by property, by a literal element access or by a plain destructuring; any other use
 *     (a non-literal element access, passed as an argument, spread, returned, assigned) of a module that exports a
 *     primitive or a wrapper is a row `file|declaration|value:module:<file>`.
 *     An `import()` whose specifier is not a literal can name a primitive file the checker never resolves, so each one is
 *     a row `file|declaration|value:import:<non-literal>` (critic K6B-R2-L1); the suite holds it to a reviewed entry.
 *  5. THE DOOR'S CALLERS: every call of `postEvent`, `postEventInternal` or `postEventInternalChecked` as
 *     `file|declaration|door function|event`, the event the string literal at the call (`<non-literal>` otherwise).
 *  5b. DRY RUNS BY FLAG ONLY (critic K6B-L7): a call handing `{ dryRun: true }` to a declaration that reaches a
 *     primitive, outside a transaction that always throws (`insideRollbackTx`) is listed as `file|declaration|callee`; the suite
 *     holds every one to a reviewed entry backed by a runtime proof that nothing it books survives.
 *  6. RUN READS: every `.run` or `.runAsync` read on a const that holds a verb's definition, as
 *     `file|declaration|verb` (only `gateOrigins` may read a gated def's unwrapped run, and it reads its parameter).
 *  7. THE VERBS that reach a row's declaration: the registered verbs whose handler references it, followed upward
 *     through every reference (a call or a value use) between declarations of `src/`, never through a verb.
 *
 * `posting-door-census.test.mjs` compares the rows with `posting-door-census.allow.json`.
 */
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const SRC = `${ROOT}/src/`;
const PRIMITIVE_FILES = new Set(['src/core/ledger/postEntry.ts', 'src/core/ledger/innerPosting.ts']);
const DOOR_FILE = 'src/core/ledger/postingRules/door.ts';
const DOOR_FUNCTIONS = new Set(['postEvent', 'postEventInternal', 'postEventInternalChecked']);
/** The door's one hand-over: the only declaration outside the primitive files whose primitive calls are no row. */
const HAND_OVER = `${DOOR_FILE}|handOver`;

const relOf = (fileName) => relative(ROOT, fileName).replace(/\\/g, '/');

let cached = null;

/**
 * One program over the repository's own `tsconfig.json`. `overlay` (the self-test only) adds virtual files, keyed by
 * their path relative to the repository root, so the generator can be shown a probe it must find.
 */
function program(overlay) {
  const read = ts.readConfigFile(`${ROOT}/tsconfig.json`, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  const options = { ...parsed.options, noEmit: true };
  if (overlay === undefined) return ts.createProgram(parsed.fileNames, options);
  const extra = new Map(Object.entries(overlay).map(([rel, text]) => [`${ROOT}/${rel}`, text]));
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, ...rest) => (extra.has(name) ? ts.createSourceFile(name, extra.get(name), lang, true) : getSourceFile(name, lang, ...rest));
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => extra.has(name) || fileExists(name);
  const readFile = host.readFile.bind(host);
  host.readFile = (name) => extra.get(name) ?? readFile(name);
  return ts.createProgram([...parsed.fileNames, ...extra.keys()], options, host);
}

function isFunctionLike(n) {
  return n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
}

/**
 * The verb a definition call names: its first argument is a registered verb's name, or is itself such a call (a
 * wrapper such as `withPrevalidate(ctxAction('book_bank_line', ...), check)` names the same verb).
 */
function verbNamed(call, verbs) {
  const a0 = call.arguments[0];
  if (a0 === undefined) return undefined;
  if (ts.isStringLiteral(a0)) return verbs.has(a0.text) ? a0.text : undefined;
  if (ts.isCallExpression(a0)) return verbNamed(a0, verbs);
  return undefined;
}

/** Whether a node holds a `return` of its own function (one inside a nested function returns from that one). */
function returnsOutOf(node) {
  let found = false;
  const visit = (n) => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) found = true;
    else ts.forEachChild(n, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}

/**
 * Whether `call` runs inside a transaction that can never commit (critic K6B-L7: the `{ dryRun: true }` literal alone
 * is not trusted, since a callee that ignored it would post for real). From the call outward, every enclosing function
 * is a thunk handed straight to a call (`runGuarded(() => ...)`), up to the callback of a `.tx(...)` call whose body
 * has no `return` of its own and ends in a `throw`: whatever the callee writes, the transaction throws and rolls back.
 * Residual: a thunk its receiver deferred past the transaction would escape; every such receiver today
 * (`runGuarded`) calls it at once.
 */
function insideRollbackTx(call) {
  for (let n = call; n.parent; n = n.parent) {
    const f = n.parent;
    if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f)) {
      if (ts.isFunctionLike(f) || ts.isClassLike(f) || ts.isSourceFile(f)) return false;
      continue;
    }
    const holder = f.parent;
    if (holder === undefined || !ts.isCallExpression(holder) || !holder.arguments.includes(f)) return false;
    const isTx = ts.isPropertyAccessExpression(holder.expression) && holder.expression.name.text === 'tx';
    if (!isTx) continue;
    if (!ts.isBlock(f.body) || returnsOutOf(f.body)) return false;
    const last = f.body.statements[f.body.statements.length - 1];
    return last !== undefined && ts.isThrowStatement(last);
  }
  return false;
}

/** Whether a call hands `{ dryRun: true }` to its callee (a dry run by its flag). */
function isDryRunCall(call) {
  return call.arguments.some(
    (a) => ts.isObjectLiteralExpression(a) && a.properties.some((q) => ts.isPropertyAssignment(q) && q.name.getText() === 'dryRun' && q.initializer.kind === ts.SyntaxKind.TrueKeyword),
  );
}

/**
 * The declaration a node sits in, by the census's naming rule. `verbs` is the set of registered verb names. With
 * `self`, the node itself counts (the key of a declaration, not of a site inside it).
 */
function keyOf(node, verbs, self = false) {
  let outer = null;
  let cls = null;
  for (let p = self ? node : node.parent, child = self ? undefined : node; p; child = p, p = p.parent) {
    // A handler written inside an actions array: named by its verb.
    if (ts.isCallExpression(p) && child !== p.expression && p.arguments.length > 1 && child !== p.arguments[0]) {
      const verb = verbNamed(p, verbs);
      if (verb !== undefined) return `verb:${verb}`;
    }
    if (ts.isObjectLiteralExpression(p)) {
      const name = p.properties.find((q) => ts.isPropertyAssignment(q) && q.name && q.name.getText() === 'name');
      const hasRun = p.properties.some((q) => q.name && ['run', 'runAsync'].includes(q.name.getText()));
      if (name !== undefined && hasRun && ts.isStringLiteral(name.initializer) && verbs.has(name.initializer.text)) return `verb:${name.initializer.text}`;
    }
    if ((ts.isMethodDeclaration(p) || ts.isConstructorDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && ts.isClassLike(p.parent)) {
      const m = ts.isConstructorDeclaration(p) ? 'constructor' : p.name.getText();
      cls = `${p.parent.name?.text ?? '(class)'}.${m}`;
    }
    if (ts.isFunctionDeclaration(p) && p.name) outer = p.name.text;
    else if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) outer = p.name.text;
    else if (ts.isClassDeclaration(p) && cls === null && p.name) outer = p.name.text;
  }
  return cls ?? outer ?? '(module)';
}

/** The declaration node a symbol names, through import aliases; undefined when it is not a value of `src/`. */
function declOf(checker, symbol) {
  if (symbol === undefined) return undefined;
  let s = symbol;
  if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
  const d = s.declarations?.[0];
  if (d === undefined) return undefined;
  if (!d.getSourceFile().fileName.startsWith(SRC)) return undefined;
  return d;
}

/** The function name a declaration node declares, or undefined when it is no function-valued declaration. */
function functionName(d) {
  if (ts.isFunctionDeclaration(d) && d.name) return d.name.text;
  if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && isFunctionLike(d.initializer)) return d.name.text;
  if (ts.isMethodDeclaration(d) && d.name) return d.name.getText();
  return undefined;
}

function isExported(d) {
  const holder = ts.isVariableDeclaration(d) ? d.parent?.parent : d;
  return (ts.getCombinedModifierFlags(holder) & ts.ModifierFlags.Export) !== 0;
}

/** Whether an identifier sits where a value use is no use: a declaration's own name, an import/export specifier, a type. */
function notAValueUse(id) {
  const p = id.parent;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  if ((ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isMethodDeclaration(p)) && p.name === id) return true;
  for (let q = p; q; q = q.parent) {
    if (ts.isTypeQueryNode(q) || ts.isTypeReferenceNode(q) || ts.isTypeAliasDeclaration(q) || ts.isInterfaceDeclaration(q)) return true;
    if (ts.isStatement(q) || ts.isSourceFile(q)) break;
  }
  return false;
}

/** The node a value flows into: up through parentheses, `await`, `!` and type assertions. */
function climb(n) {
  let c = n;
  while (c.parent && (ts.isParenthesizedExpression(c.parent) || ts.isAwaitExpression(c.parent) || ts.isNonNullExpression(c.parent) || ts.isAsExpression(c.parent) || ts.isSatisfiesExpression?.(c.parent) || ts.isTypeAssertionExpression(c.parent))) c = c.parent;
  return c;
}

/** The module symbol of a source file of `src/` that `symbol` names (through aliases), else undefined. */
function srcModule(checker, symbol) {
  if (symbol === undefined) return undefined;
  const s = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const d = s.declarations?.[0];
  return d !== undefined && ts.isSourceFile(d) && d.fileName.startsWith(SRC) && !d.isDeclarationFile ? s : undefined;
}

/** Whether a literal-keyed element access key (`'postEntry'`, a template without substitutions, a number). */
function literalKey(arg) {
  return arg !== undefined && (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg));
}

/** A destructuring that only names properties (no rest, no computed key but a literal): it reads like `L.x`. */
function plainPattern(name) {
  if (!ts.isObjectBindingPattern(name)) return false;
  return name.elements.every((e) => e.dotDotDotToken === undefined && (e.propertyName === undefined || !ts.isComputedPropertyName(e.propertyName) || literalKey(e.propertyName.expression)));
}

/**
 * The census. `verbs`: the registered verb names (`ACTIONS.map((a) => a.name)` from `dist/api/registry.js`).
 * Returns `{ primitives, wrappers, rows, values, doorCalls, verbsReaching }`.
 */
export function postingDoorCensus(verbs, overlay) {
  if (overlay === undefined && cached !== null) return cached;
  const verbSet = new Set(verbs);
  const prog = program(overlay);
  const checker = prog.getTypeChecker();
  const files = prog.getSourceFiles().filter((sf) => sf.fileName.startsWith(SRC) && !sf.isDeclarationFile);

  /** Every call and every value reference between declarations of src/, as sites. */
  const calls = []; // { site, siteKey, file, target, targetKey, targetFile, targetName }
  const refs = []; // { siteKey, targetKey } for the verb reach
  const values = []; // value uses, judged once the sets are known
  const declKey = (d) => `${relOf(d.getSourceFile().fileName)}|${keyOf(d, verbSet, true)}`;
  /** Every read of `.run` or `.runAsync` on a const that holds a verb's definition: `file|declaration|verb`. */
  const runReads = [];
  /** Dry-run calls by their flag alone, outside a transaction that always rolls back (K6B-L7). */
  const dryByFlagOnly = [];


  /**
   * MODULE OBJECTS (critic K6B-M1). `moduleOf(node)`: the `src/` module a node evaluates to, when it is a namespace
   * import, an `import()` of a `src/` file, or a variable or parameter that holds one (`moduleVars`, a fixed point over
   * `const m = await import(...)`, `const m2 = m` and `import(...).then((m) => ...)`).
   */
  const moduleVars = new Map(); // symbol -> module symbol
  const moduleOf = (n) => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) return srcModule(checker, n.arguments[0] && checker.getSymbolAtLocation(n.arguments[0]));
    if (!ts.isIdentifier(n) || notAValueUse(n)) return undefined;
    const symbol = checker.getSymbolAtLocation(n);
    if (symbol === undefined) return undefined;
    return moduleVars.get(symbol) ?? srcModule(checker, symbol);
  };
  const moduleNodes = [];
  for (const sf of files) {
    const visit = (n) => {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) moduleNodes.push(n);
      else if (ts.isIdentifier(n) && !notAValueUse(n)) moduleNodes.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  /** The variable or parameter a module object is bound to by a plain `const x =` or a `.then((x) => ...)`. */
  const boundTo = (n) => {
    const at = climb(n);
    const p = at.parent;
    if (p && ts.isVariableDeclaration(p) && p.initializer === at && ts.isIdentifier(p.name)) return p.name;
    if (p && ts.isPropertyAccessExpression(p) && p.expression === at && p.name.text === 'then' && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      const cb = p.parent.arguments[0];
      const first = cb !== undefined && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) ? cb.parameters[0] : undefined;
      if (first !== undefined && ts.isIdentifier(first.name)) return first.name;
    }
    return undefined;
  };
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of moduleNodes) {
      const m = moduleOf(n);
      if (m === undefined) continue;
      const name = boundTo(n);
      const symbol = name === undefined ? undefined : checker.getSymbolAtLocation(name);
      if (symbol !== undefined && !moduleVars.has(symbol)) {
        moduleVars.set(symbol, m);
        grew = true;
      }
    }
  }
  /** Module objects used other than by property, by a literal element access, by a plain destructuring or a binding. */
  const moduleEscapes = []; // { siteKey, module }
  for (const n of moduleNodes) {
    const m = moduleOf(n);
    if (m === undefined) continue;
    const at = climb(n);
    const p = at.parent;
    if (p === undefined) continue;
    if (ts.isPropertyAccessExpression(p) && p.expression === at) continue;
    if (ts.isElementAccessExpression(p) && p.expression === at && literalKey(p.argumentExpression)) continue;
    if (ts.isVariableDeclaration(p) && p.initializer === at && (ts.isIdentifier(p.name) || plainPattern(p.name))) continue;
    if (ts.isExportAssignment(p) || ts.isExportSpecifier(p)) continue;
    moduleEscapes.push({ siteKey: `${relOf(n.getSourceFile().fileName)}|${keyOf(n, verbSet)}`, module: m });
  }

  for (const sf of files) {
    const file = relOf(sf.fileName);
    /** One reference at `site` to the function `d`; `callee` is the expression a call would have as its callee. */
    const reference = (site, callee, d) => {
      const siteKey = `${file}|${keyOf(site, verbSet)}`;
      const targetKey = declKey(d);
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined;
      const dry = call !== undefined && isDryRunCall(call);
      refs.push({ siteKey, targetKey, dry });
      if (call !== undefined) {
        // K6B-L7: a dry run the census cannot prove rolls back (no always-throwing transaction around it) is listed, so
        // the suite holds it to a reviewed entry with a runtime proof; the flag alone is never trusted.
        if (dry && !insideRollbackTx(call)) dryByFlagOnly.push({ siteKey, targetKey, targetName: functionName(d) });
        calls.push({ call, file, siteKey, target: d, targetKey, targetFile: relOf(d.getSourceFile().fileName), targetName: functionName(d), dry });
      } else {
        values.push({ file, siteKey, target: d, targetKey, targetName: functionName(d) });
      }
    };
    const visit = (n) => {
      if (ts.isPropertyAccessExpression(n) && ['run', 'runAsync'].includes(n.name.text) && ts.isIdentifier(n.expression)) {
        const d = declOf(checker, checker.getSymbolAtLocation(n.expression));
        const init = d !== undefined && ts.isVariableDeclaration(d) ? d.initializer : undefined;
        const verb = init !== undefined && ts.isCallExpression(init) ? verbNamed(init, verbSet) : undefined;
        if (verb !== undefined) runReads.push(`${file}|${keyOf(n, verbSet)}|${verb}`);
      }
      if (ts.isIdentifier(n) && !notAValueUse(n)) {
        const at = n.parent;
        const symbol =
          ts.isShorthandPropertyAssignment(at) && at.name === n
            ? checker.getShorthandAssignmentValueSymbol(at)
            : // K6B-R4-M2: `const { postEntry } = L` names the property its pattern reads, not only the variable it declares.
              ts.isBindingElement(at) && at.name === n && at.propertyName === undefined
              ? checker.getTypeAtLocation(at.parent).getProperty(n.text)
              : checker.getSymbolAtLocation(n);
        const d = declOf(checker, symbol);
        if (d !== undefined && functionName(d) !== undefined) {
          const parent = n.parent;
          // `L.postEntry(...)`: the name of a property access called is the callee.
          const viaProperty = ts.isPropertyAccessExpression(parent) && parent.name === n && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
          reference(n, viaProperty ? parent : n, d);
        }
      }
      // K6B-M1: `L['postEntry'](...)` and `(await import(...))['postEntry'](...)` resolve like a property access.
      if (ts.isElementAccessExpression(n) && literalKey(n.argumentExpression)) {
        const key = n.argumentExpression.text;
        const symbol = checker.getSymbolAtLocation(n.argumentExpression) ?? checker.getTypeAtLocation(n.expression).getProperty(key);
        const d = declOf(checker, symbol);
        if (d !== undefined && functionName(d) !== undefined) reference(n, n, d);
      }
      // `const { 'postEntry': p } = L` and `const { ['postEntry']: p } = L`: the same read, its key a literal.
      if (ts.isBindingElement(n) && n.propertyName !== undefined && !ts.isIdentifier(n.propertyName)) {
        const key = ts.isComputedPropertyName(n.propertyName) ? n.propertyName.expression : n.propertyName;
        const d = literalKey(key) ? declOf(checker, checker.getTypeAtLocation(n.parent).getProperty(key.text)) : undefined;
        if (d !== undefined && functionName(d) !== undefined) reference(n, n, d);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // 1. The primitives: postEntryUnder and every function of the two files that calls one (the fixed point).
  const primitives = new Set(['src/core/ledger/postEntry.ts|postEntryUnder']);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of calls) {
      const fileOfSite = c.siteKey.split('|')[0];
      if (!PRIMITIVE_FILES.has(fileOfSite) || !primitives.has(c.targetKey) || primitives.has(c.siteKey)) continue;
      primitives.add(c.siteKey);
      grew = true;
    }
  }

  // 2. The wrappers: the fixed point over the declarations of the files that hold a primitive call outside the
  // primitive files and the door's hand-over. Only `handOver` is exempt (critic K6B-M2): any other declaration of
  // `door.ts` that calls a primitive is a row, joins the wrappers, and its callers are rows too.
  const outside = (key) => !PRIMITIVE_FILES.has(key.split('|')[0]) && key !== HAND_OVER;
  const posterFiles = new Set(calls.filter((c) => primitives.has(c.targetKey) && outside(c.siteKey)).map((c) => c.file));
  const inSet = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of calls) {
      if (!posterFiles.has(c.file) || !outside(c.siteKey) || inSet.has(c.siteKey)) continue;
      if (primitives.has(c.targetKey) || (inSet.has(c.targetKey) && posterFiles.has(c.targetFile))) {
        inSet.add(c.siteKey);
        grew = true;
      }
    }
  }
  const exportedKeys = new Set();
  for (const c of [...calls, ...values]) if (inSet.has(c.targetKey) && isExported(c.target)) exportedKeys.add(c.targetKey);
  // An exported member of the set that nobody references yet is still a wrapper: find it by its own declaration.
  for (const sf of files) {
    const file = relOf(sf.fileName);
    if (!posterFiles.has(file)) continue;
    for (const st of sf.statements) {
      const ds = ts.isVariableStatement(st) ? st.declarationList.declarations : [st];
      for (const d of ds) {
        if (functionName(d) !== undefined && isExported(d) && inSet.has(declKey(d))) exportedKeys.add(declKey(d));
      }
    }
  }
  const wrappers = exportedKeys;
  const posting = (key) => primitives.has(key) || wrappers.has(key);

  // 3. The rows.
  const counts = new Map();
  const rowTarget = new Map();
  const rowLiveCall = new Set();
  for (const c of calls) {
    if (!posting(c.targetKey) || !outside(c.siteKey) || c.siteKey === c.targetKey) continue;
    const row = `${c.siteKey}|${c.targetName}`;
    counts.set(row, (counts.get(row) ?? 0) + 1);
    rowTarget.set(row, c.targetKey);
    if (!c.dry) rowLiveCall.add(row);
  }
  // A row ROLLS BACK when nothing it reaches posts outside a dry run: every call of the row hands `{ dryRun: true }`,
  // or its callee reaches no primitive but through such a call (generated, never declared).
  const live = new Set(primitives);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of calls) {
      if (c.dry || c.siteKey === c.targetKey || live.has(c.siteKey) || !live.has(c.targetKey)) continue;
      live.add(c.siteKey);
      grew = true;
    }
  }
  const rows = [...counts]
    .map(([key, count]) => ({ key, count, rollsBack: !rowLiveCall.has(key) || !live.has(rowTarget.get(key)) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));

  // 4. Value uses of a primitive or a wrapper (the door's hand-over calls them; a call is no value use).
  const valueRows = values.filter((v) => posting(v.targetKey)).map((v) => `${v.siteKey}|value:${v.targetName}`);
  // A module object of a file that exports a primitive or a wrapper (directly or by re-export), used by anything but a
  // property, a literal element access or a plain destructuring (K6B-M1).
  const exportsPosting = new Map();
  const postsThrough = (m) => {
    if (!exportsPosting.has(m)) {
      exportsPosting.set(
        m,
        checker.getExportsOfModule(m).some((e) => {
          const d = declOf(checker, e);
          return d !== undefined && functionName(d) !== undefined && posting(declKey(d));
        }),
      );
    }
    return exportsPosting.get(m);
  };
  for (const e of moduleEscapes) if (postsThrough(e.module)) valueRows.push(`${e.siteKey}|value:module:${relOf(e.module.declarations[0].fileName)}`);
  // K6B-R2-L1: an `import()` of a computed specifier resolves to no module, so nothing read from it is visible here.
  for (const n of moduleNodes) {
    if (!ts.isCallExpression(n) || (n.arguments[0] !== undefined && ts.isStringLiteralLike(n.arguments[0]))) continue;
    valueRows.push(`${relOf(n.getSourceFile().fileName)}|${keyOf(n, verbSet)}|value:import:<non-literal>`);
  }
  valueRows.sort();

  // 5. The door's callers.
  const doorCounts = new Map();
  for (const c of calls) {
    // A door call from inside door.ts is a door call like any other (K6B-M2): the twins call only `handOver`.
    if (c.targetFile !== DOOR_FILE || !DOOR_FUNCTIONS.has(c.targetName)) continue;
    const a = c.call.arguments[1];
    const event = a !== undefined && ts.isStringLiteral(a) ? a.text : '<non-literal>';
    const row = `${c.siteKey}|${c.targetName}|${event}`;
    doorCounts.set(row, (doorCounts.get(row) ?? 0) + 1);
  }
  const doorCalls = [...doorCounts].map(([key, count]) => ({ key, count })).sort((a, b) => (a.key < b.key ? -1 : 1));

  // 6. The verbs reaching a declaration: upward through every reference, never through a verb.
  const allReferrers = new Map();
  for (const r of refs) {
    if (r.siteKey === r.targetKey) continue;
    if (!allReferrers.has(r.targetKey)) allReferrers.set(r.targetKey, new Set());
    allReferrers.get(r.targetKey).add(r.siteKey);
  }
  const referrers = new Map();
  for (const r of refs) {
    if (r.siteKey === r.targetKey || r.dry) continue;
    if (!referrers.has(r.targetKey)) referrers.set(r.targetKey, new Set());
    referrers.get(r.targetKey).add(r.siteKey);
  }
  /**
   * `stopAt(key)`: true for a declaration the walk does not pass (a row site whose own entry says what it posts
   * whoever calls it, and that entry takes no caller-named lines). A dry-run call is no edge: nothing it books
   * survives.
   */
  const verbsReaching = (declarationKey, stopAt = () => false) => {
    const out = new Set();
    const seen = new Set([declarationKey]);
    const queue = [declarationKey];
    while (queue.length > 0) {
      const k = queue.shift();
      const name = k.split('|')[1];
      if (name.startsWith('verb:')) {
        out.add(name.slice('verb:'.length));
        continue;
      }
      if (k !== declarationKey && stopAt(k)) continue;
      for (const up of referrers.get(k) ?? []) {
        if (!seen.has(up)) {
          seen.add(up);
          queue.push(up);
        }
      }
    }
    return [...out].sort();
  };

  const result = {
    runReads: runReads.sort(),
    // Only those whose callee reaches a primitive by a live call: a flag handed to a function that cannot post
    // excludes nothing from the walk.
    dryByFlagOnly: [...new Set(dryByFlagOnly.filter((c) => live.has(c.targetKey)).map((c) => `${c.siteKey}|${c.targetName}`))].sort(),
    referrersOf: (key) => [...(allReferrers.get(key) ?? [])].sort(),
    primitives: [...primitives].sort(),
    wrappers: [...wrappers].sort(),
    rows,
    values: valueRows,
    doorCalls,
    verbsReaching,
  };
  if (overlay === undefined) cached = result;
  return result;
}
