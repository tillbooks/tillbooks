// A46 K1 (§3.3, US-A46.54): the guards on the NEW doors only. They make no claim about existing code,
// which is §H-TENANT's subject, as today. Every guard is re-proved each run on a synthetic source that
// carries its mutant, so no guard concludes from silence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, dirname, resolve } from 'node:path';
import ts from 'typescript';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { GROUP_TABLES } from '../../dist/core/group/schema.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const rel = (p) => relative(ROOT, p).split('\\').join('/');

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const GROUP_FILES = [...walk(join(ROOT, 'src/core/group')), join(ROOT, 'src/api/group-actions.ts')];
const IC_FILES = [...walk(join(ROOT, 'src/core/intercompany')), ...[join(ROOT, 'src/core/vat/group.ts')].filter(existsSync)];

// --- (2) the import ALLOW list: (module, name), `t` marks a type-only name ---------------------------------
const ANY_FILE = {
  'src/core/result.ts': { ok: 'v', err: 'v', Result: 't', Err: 't' },
  'src/money.ts': '*',
  'src/core/store/idempotencyArgs.ts': { canonicalJson: 'v' },
  'src/core/clock.ts': { Clock: 't' },
  'src/core/ids.ts': { IdGen: 't' },
  'src/core/settings/registry.ts': { settingDef: 'v', SettingDef: 't' },
  'node:crypto': { createHash: 'v' },
};
const PER_FILE = {
  'src/core/group/port.ts': {
    'src/core/store/sqlite-store.ts': { SqliteStore: 't' },
    // US-A24.32: a flag of the running call, no row of any book: a read over companies is refused in the view of a role.
    'src/core/access/roleView.ts': { inRoleView: 'v' },
  },
  'src/core/group/gate.ts': {
    'src/core/store/sqlite-store.ts': { SqliteStore: 't' },
    'src/core/context.ts': { makeContext: 'v' },
    'src/core/ledger/auditLog.ts': { appendAuditLog: 'v' },
    'src/core/access/capability.ts': { capabilityFor: 'v', capabilityPort: 'v', isProvisioned: 'v' },
    'src/core/access/actionCapabilities.ts': { requiredCapabilitiesFor: 'v' },
    'src/core/access/accessRules.ts': { actionBlockRefusal: 'v' },
    'src/core/reports/statements.ts': { computeTrialBalance: 'v' },
    'src/core/accounts/accounts.ts': { listAccounts: 'v' },
    'src/core/debtors/openItems.ts': { listOpenItems: 'v' },
    'src/core/purchase/kreditorenReports.ts': { vendorOpenItems: 'v' },
    'src/core/ledger/periods.ts': { listPeriodLocks: 'v' },
    'src/core/sales/contact.ts': { getContact: 'v' },
    'src/core/search/index.ts': { searchGlobal: 'v' },
    'src/core/files/index.ts': { searchFiles: 'v' },
  },
  // US-A46.18: a kind nobody knows is refused before any company is read.
  'src/core/group/search.ts': { 'src/core/search/index.ts': { SEARCHABLE_KIND_IDS: 'v' } },
  'src/api/group-actions.ts': { 'src/api/registry.ts': { ApiDeps: 't', ActionDef: 't', actionInputTypeMismatch: 'v' } },
  // A46 K2: the OR 959a position of a Konzern account, derived like a company's; the rate's one exact parser.
  'src/core/group/chart.ts': { 'src/core/reports/sections.ts': { bilanzSectionFor: 'v', erfolgSectionFor: 'v' } },
  // US-A46.124: a difference is translated at the group's own rate before the tolerance judges it.
  'src/core/group/reconcile.ts': { 'src/core/fx/rateMath.ts': { parseRate: 'v', convertMinor: 'v' }, 'src/core/fx/rateWindow.ts': { groupRateInForce: 'v' } },
  'src/core/group/fx.ts': { 'src/core/fx/rateMath.ts': { parseRate: 'v', formatRate: 'v' } },
};

function resolveModule(fromRel, spec) {
  if (!spec.startsWith('.')) return spec;
  const abs = resolve(dirname(join(ROOT, fromRel)), spec);
  return rel(abs).replace(/\.js$/, '.ts');
}

/** Every import violation of `source` (written as `fileRel`) against the ALLOW list. */
export function importViolations(fileRel, source) {
  const sf = ts.createSourceFile(fileRel, source, ts.ScriptTarget.ES2022, true);
  const out = [];
  const inFolder = (m) => m.startsWith('src/core/group/') || (m.startsWith('src/api/group-actions'));
  const allowedFor = (m) => PER_FILE[fileRel]?.[m] ?? ANY_FILE[m];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const m = resolveModule(fileRel, node.moduleSpecifier.text);
      if (!inFolder(m)) {
        const clause = node.importClause;
        const allow = allowedFor(m);
        if (clause === undefined) out.push(`${m}: side-effect import`);
        else {
          if (clause.name !== undefined) out.push(`${m}: default import`);
          const b = clause.namedBindings;
          if (b !== undefined && ts.isNamespaceImport(b)) out.push(`${m}: namespace import`);
          if (b !== undefined && ts.isNamedImports(b)) {
            for (const el of b.elements) {
              const name = (el.propertyName ?? el.name).text;
              const typeOnly = clause.isTypeOnly || el.isTypeOnly;
              const kind = allow === '*' ? 'v' : allow?.[name];
              if (kind === undefined) out.push(`${m}: ${name} is not on the ALLOW list`);
              else if (kind === 't' && !typeOnly) out.push(`${m}: ${name} must be imported as a type`);
            }
          }
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const m = resolveModule(fileRel, node.moduleSpecifier.text);
      if (!inFolder(m)) out.push(`${m}: export from an outside module`);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push('dynamic import()');
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') out.push('require()');
    }
    if (ts.isAsExpression(node)) {
      const t = node.type.getText(sf);
      if (t === 'any') out.push('as any');
      if (t === 'unknown' && ts.isAsExpression(node.parent)) out.push('as unknown as');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

test('US-A46.54 (2): every import of the group folder and group-actions.ts is on its ALLOW list', () => {
  assert.ok(GROUP_FILES.length >= 7, 'the walk found the group files');
  const bad = GROUP_FILES.flatMap((f) => importViolations(rel(f), readFileSync(f, 'utf8')).map((v) => `${rel(f)}: ${v}`));
  assert.deepEqual(bad, []);
});

test('US-A46.54 (2) bites: wiredContext from registry, icOutboxSend in gate.ts, a value SqliteStore, as any', () => {
  assert.equal(importViolations('src/core/group/close.ts', "import { wiredContext } from '../../api/registry.js';").length, 1);
  assert.equal(importViolations('src/core/group/gate.ts', "import { icOutboxSend } from '../intercompany/outbox.js';").length, 1);
  assert.equal(importViolations('src/core/group/gate.ts', "import { SqliteStore } from '../store/sqlite-store.js';").length, 1);
  assert.equal(importViolations('src/core/group/view.ts', "import { makeContext } from '../context.js';").length, 1);
  assert.equal(importViolations('src/core/group/view.ts', 'const x = (1 as any);').length, 1);
  assert.equal(importViolations('src/core/group/view.ts', 'const x = (1 as unknown as string);').length, 1);
  assert.equal(importViolations('src/core/group/view.ts', "import * as r from '../result.js';").length, 1);
});

// --- (2b) SQL only in port.ts, naming only GROUP_TABLES ------------------------------------------------------
const SQL_WORD = /\b(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/;

export function sqlViolations(fileRel, source) {
  const sf = ts.createSourceFile(fileRel, source, ts.ScriptTarget.ES2022, true);
  const out = [];
  const isPort = fileRel === 'src/core/group/port.ts';
  const visit = (node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) && SQL_WORD.test(node.getText(sf))) {
      if (!isPort) out.push(`SQL literal outside port.ts: ${node.getText(sf).slice(0, 60)}`);
      else {
        if (ts.isTemplateExpression(node)) out.push('a SQL literal interpolates');
        for (const t of tablesIn(node.getText(sf))) if (!GROUP_TABLES.includes(t)) out.push(`port.ts names ${t}, not in GROUP_TABLES`);
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const n = node.name.text;
      if (['prepare', 'exec', 'transaction'].includes(n) && !isPort) out.push(`.${n} outside port.ts`);
      if (n === 'tx' && fileRel !== 'src/api/group-actions.ts') out.push('.tx outside group-actions.ts');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function tablesIn(sql) {
  const found = new Set();
  for (const m of sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+([A-Za-z_][\w]*)/g)) {
    if (!['ON', 'SET'].includes(m[1])) found.add(m[1]);
  }
  for (const m of sql.matchAll(/\b(?:BEFORE|AFTER)\s+(?:UPDATE|DELETE|INSERT)\s+ON\s+([A-Za-z_][\w]*)/g)) found.add(m[1]);
  return [...found];
}

test('US-A46.54 (2b): SQL appears only in port.ts and names only GROUP_TABLES', () => {
  const bad = GROUP_FILES.flatMap((f) => sqlViolations(rel(f), readFileSync(f, 'utf8')).map((v) => `${rel(f)}: ${v}`));
  assert.deepEqual(bad, []);
  const port = readFileSync(join(ROOT, 'src/core/group/port.ts'), 'utf8');
  assert.ok(tablesIn(port).length >= GROUP_TABLES.length, 'the table extractor reads the port');
});

test('US-A46.54 (2b) bites: a SELECT of journal_line in a group file, and in port.ts', () => {
  assert.ok(sqlViolations('src/core/group/close.ts', "const q = 'SELECT * FROM journal_line WHERE workspace_id = ?';").length >= 1);
  assert.ok(sqlViolations('src/core/group/port.ts', "const q = 'SELECT * FROM journal_line WHERE workspace_id = ?';").length >= 1);
  assert.ok(sqlViolations('src/core/group/view.ts', 'store.db.prepare(x);').length >= 1);
});

// --- gate.ts: pinned exports, no property access on a member context or a store ---------------------------
test('US-A46.54 (M1, M2): gate.ts exports exactly bindGate and admitCompanies and touches no context or store property', () => {
  const file = join(ROOT, 'src/core/group/gate.ts');
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(sf)).map((s) => s.name).sort();
  assert.deepEqual(exports, ['admitCompanies', 'bindGate']);
  const bad = [];
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const t = checker.getTypeAtLocation(node.expression);
      const name = (t.aliasSymbol ?? t.getSymbol())?.getName();
      if (name === 'WorkspaceContext' || name === 'SqliteStore') bad.push(node.getText(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.deepEqual(bad, []);
});

// --- GROUP_TABLES introspected on a fresh file -------------------------------------------------------------
test('US-A46.54: every GROUP_TABLES table has group_id NOT NULL and no workspace_id, and every group_* table is listed', () => {
  const store = new SqliteStore();
  const db = store.db;
  for (const t of GROUP_TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all();
    assert.ok(cols.length > 0, `${t} exists`);
    const gid = cols.find((c) => c.name === 'group_id');
    assert.ok(gid !== undefined && gid.notnull === 1, `${t}.group_id NOT NULL`);
    assert.equal(cols.some((c) => c.name === 'workspace_id'), false, `${t} has no workspace_id`);
    assert.equal(db.prepare(`PRAGMA foreign_key_list(${t})`).all().some((f) => f.table === 'workspace'), false, `${t} references no company`);
  }
  const groupNamed = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'group\\_%' ESCAPE '\\'").all().map((r) => r.name);
  for (const t of groupNamed) assert.ok(GROUP_TABLES.includes(t), `${t} is in GROUP_TABLES`);
});

// --- (1) one writer of ic_outbox ---------------------------------------------------------------------------
test('US-A46.54 (1): the SQL name ic_outbox appears in src/ only in the outbox writer and the schema', () => {
  const allowed = new Set(['src/core/intercompany/outbox.ts', 'src/core/store/schema.ts']);
  const hits = walk(join(ROOT, 'src')).filter((f) => /\bic_outbox\b/.test(readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(hits.filter((h) => !allowed.has(h)), []);
});

// --- (1b) A46 K2: the company side reads group tables in ONE place, and one file names ic_vat_map -------------
const GROUP_TABLE_READ = (t) => new RegExp(`\\b(FROM|JOIN)\\s+${t}\\b`);

/** Files outside the group folder whose source reads a group table by SQL. */
export function groupTableReaders(files) {
  return files.filter((f) => !f.rel.startsWith('src/core/group/') && GROUP_TABLES.some((t) => GROUP_TABLE_READ(t).test(f.source))).map((f) => f.rel);
}

test('US-A46.1 (§4.1d, K2): outside the group folder only groupFacts.ts reads a group table, and only vatMap.ts names ic_vat_map', () => {
  const files = walk(join(ROOT, 'src')).map((f) => ({ rel: rel(f), source: readFileSync(f, 'utf8') }));
  assert.deepEqual(groupTableReaders(files).filter((r) => r !== 'src/core/intercompany/groupFacts.ts'), []);
  const vat = files.filter((f) => /\bic_vat_map\b/.test(f.source)).map((f) => f.rel);
  assert.deepEqual(vat, ['src/core/intercompany/vatMap.ts']);
});

test('US-A46.1 (K2) bites: a company file selecting group_setting, and a second file naming ic_vat_map', () => {
  const forged = [{ rel: 'src/core/fx/rates.ts', source: "db.prepare('SELECT value_json FROM group_setting WHERE group_id = ?')" }];
  assert.deepEqual(groupTableReaders(forged), ['src/core/fx/rates.ts']);
  assert.ok(/\bic_vat_map\b/.test("db.prepare('SELECT * FROM ic_vat_map')"));
});

// --- (2c) the intercompany lint (b), re-proved on its mutants ---------------------------------------------
const IC_BANNED_IMPORTS = new Set(['appendAuditLog', 'capabilityFor', 'makeContext', 'wiredContext', 'ctxOf']);

export function intercompanyViolations(fileRel, source) {
  const sf = ts.createSourceFile(fileRel, source, ts.ScriptTarget.ES2022, true);
  const out = [];
  const keyName = (p) => (p.name === undefined ? undefined : ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : ts.isComputedPropertyName(p.name) && ts.isStringLiteral(p.name.expression) ? p.name.expression.text : undefined);
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const p of node.properties) {
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'workspaceId') out.push('object literal with workspaceId');
        else if (keyName(p) === 'workspaceId') out.push('object literal with workspaceId');
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const l = node.left;
      if ((ts.isPropertyAccessExpression(l) && l.name.text === 'workspaceId') || (ts.isElementAccessExpression(l) && ts.isStringLiteral(l.argumentExpression) && l.argumentExpression.text === 'workspaceId')) {
        out.push('assignment to workspaceId');
      }
    }
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier.text;
      if (/api\/registry(\.js)?$/.test(spec)) out.push('import from registry');
      const b = node.importClause?.namedBindings;
      if (node.importClause?.name !== undefined) out.push('default import');
      if (b !== undefined && ts.isNamespaceImport(b)) out.push('namespace import');
      if (b !== undefined && ts.isNamedImports(b)) for (const el of b.elements) if (IC_BANNED_IMPORTS.has((el.propertyName ?? el.name).text)) out.push(`import of ${(el.propertyName ?? el.name).text}`);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) out.push('export from');
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) out.push('dynamic import');
    if (ts.isAsExpression(node) && (node.type.getText(sf) === 'any' || (node.type.getText(sf) === 'unknown' && ts.isAsExpression(node.parent)))) out.push('cast');
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

test('US-A46.54 (2c): the intercompany lint is green over src/core/intercompany/** and vat/group.ts (none exist before K3)', () => {
  const bad = IC_FILES.flatMap((f) => intercompanyViolations(rel(f), readFileSync(f, 'utf8')).map((v) => `${rel(f)}: ${v}`));
  assert.deepEqual(bad, []);
});

test('US-A46.54 (2c) bites: the spread forge, Object.assign, an assignment, a computed key, a banned import', () => {
  const forms = [
    'function takeItem(ctx, item) { if (item.pdf.length > 1e9) return captureIntake({ ...ctx, workspaceId: item.from_workspace }); }',
    'const c = Object.assign({}, ctx, { workspaceId: x });',
    'ctx.workspaceId = x;',
    'ctx["workspaceId"] = x;',
    'const c = { ["workspaceId"]: x };',
    'const workspaceId = x; const c = { workspaceId };',
    "import { appendAuditLog } from '../ledger/auditLog.js';",
    "import { ACTIONS } from '../../api/registry.js';",
  ];
  for (const f of forms) assert.ok(intercompanyViolations('src/core/intercompany/mirror.ts', f).length >= 1, f);
});
