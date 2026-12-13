// The SQL export of a release book, and the way back to a file.
//
// A book is committed as text (`books/<release>.sql.gz`), never as a SQLite file: the private-data scan reads
// every shipped file to the bottom and refuses one it cannot read, and it cannot read a database. The export is
// complete: every schema object as the release stored it in `sqlite_master`, every row of every table with its
// rowid, and the schema generation. `scripts/upgrade/build-release-book.mjs` proves at build time that the file
// rebuilt from the export has the same digest as the file the release wrote (`bookDigest`), and the suite checks
// the digest again after it rebuilds the file, so the book under test is the release's book, object for object
// and row for row.
//
// Every function takes an open `better-sqlite3` handle: the builder passes the RELEASE's own driver, the suite
// the repository's.

import { createHash } from 'node:crypto';

const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** The schema objects a book holds, in the order the release created them. SQLite's own objects stay out. */
function schemaObjects(db) {
  return db
    .prepare("SELECT type, name, tbl_name AS tblName, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY rowid")
    .all();
}

/** The stored columns of a table, in order. A hidden or generated column cannot be inserted and refuses the export. */
function columnsOf(db, table) {
  const cols = db.prepare('SELECT name, type, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(table);
  for (const c of cols) if (c.hidden !== 0) throw new Error(`book export: ${table}.${c.name} is a hidden or generated column`);
  return cols;
}

/** True when the table's rowid is one of its own columns (a single INTEGER PRIMARY KEY). */
function rowidIsAColumn(cols) {
  const pk = cols.filter((c) => c.pk > 0);
  return pk.length === 1 && String(pk[0].type).toUpperCase() === 'INTEGER';
}

/** One stored value as a SQL literal. Integers arrive as BigInt (`safeIntegers`), so no digit is lost. */
function literal(value, where) {
  if (value === null) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`book export: ${where} holds a non-finite number`);
    const text = String(value);
    return /[.e]/.test(text) ? text : `${text}.0`;
  }
  if (typeof value === 'string') {
    if (value.includes('\u0000')) throw new Error(`book export: ${where} holds a NUL character`);
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (Buffer.isBuffer(value)) return `X'${value.toString('hex')}'`;
  throw new Error(`book export: ${where} holds a value of type ${typeof value}`);
}

/** Every row of a table, rowid first, in rowid order, exact integers. */
function rowsOf(db, table, cols) {
  const select = `SELECT rowid, ${cols.map((c) => quoteIdent(c.name)).join(', ')} FROM ${quoteIdent(table)} ORDER BY rowid`;
  return db.prepare(select).safeIntegers(true).raw(true).all();
}

/**
 * The whole book as SQL text: tables, then rows, then indexes, triggers and views (so no trigger fires while the
 * rows go back in), then the schema generation.
 */
export function dumpBook(db) {
  const objects = schemaObjects(db);
  const out = ['-- TILL release book, SQL export v1. Written by scripts/upgrade/build-release-book.mjs.'];
  const tables = objects.filter((o) => o.type === 'table');
  for (const t of tables) out.push(`${t.sql};`);
  for (const t of tables) {
    const cols = columnsOf(db, t.name);
    const withRowid = !rowidIsAColumn(cols);
    const names = [...(withRowid ? ['rowid'] : []), ...cols.map((c) => quoteIdent(c.name))].join(', ');
    for (const row of rowsOf(db, t.name, cols)) {
      const values = (withRowid ? row : row.slice(1)).map((v, i) => literal(v, `${t.name} column ${i}`));
      out.push(`INSERT INTO ${quoteIdent(t.name)} (${names}) VALUES (${values.join(', ')});`);
    }
  }
  for (const o of objects.filter((x) => x.type !== 'table')) out.push(`${o.sql};`);
  out.push(`PRAGMA user_version = ${Number(db.pragma('user_version', { simple: true }))};`);
  return `${out.join('\n')}\n`;
}

/** Rebuild a book from its export into an EMPTY database handle. */
export function restoreBook(db, sql) {
  const existing = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n;
  if (existing !== 0) throw new Error('book restore: the target database is not empty');
  db.pragma('foreign_keys = OFF');
  db.exec('BEGIN');
  db.exec(sql);
  db.exec('COMMIT');
}

function digestValue(hash, value) {
  if (value === null) hash.update('n;');
  else if (typeof value === 'bigint') hash.update(`i${value.toString()};`);
  else if (typeof value === 'number') {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(value);
    hash.update(`r${b.toString('hex')};`);
  } else if (typeof value === 'string') hash.update(`t${Buffer.byteLength(value)}:${value};`);
  else if (Buffer.isBuffer(value)) hash.update(`b${value.length}:${value.toString('hex')};`);
  else throw new Error(`book digest: a value of type ${typeof value}`);
}

/**
 * A digest of everything a migration can see: the schema generation, every schema object (type, name, table,
 * stored SQL), and every row of every table with its rowid and the exact type of every value. Independent of the
 * order objects sit in `sqlite_master` and of the SQLite version that reads the file.
 */
export function bookDigest(db) {
  const hash = createHash('sha256');
  hash.update(`generation:${Number(db.pragma('user_version', { simple: true }))};`);
  const objects = schemaObjects(db).sort((a, b) => (a.type + a.name < b.type + b.name ? -1 : 1));
  for (const o of objects) hash.update(`object:${o.type}:${o.name}:${o.tblName}:${Buffer.byteLength(o.sql)}:${o.sql};`);
  for (const t of objects.filter((o) => o.type === 'table')) {
    const cols = columnsOf(db, t.name);
    hash.update(`table:${t.name}:${cols.map((c) => c.name).join(',')};`);
    for (const row of rowsOf(db, t.name, cols)) {
      hash.update('row:');
      for (const v of row) digestValue(hash, v);
    }
  }
  return hash.digest('hex');
}

/**
 * The stored rows of some tables as plain data, restricted to named columns, for a before and after comparison
 * across a migration that may add columns. `tables` maps a table to the columns to read; a missing table reads as
 * an empty list.
 */
export function tableRows(db, tables) {
  const out = {};
  for (const [table, columns] of Object.entries(tables)) {
    const has = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).n === 1;
    out[table] = has
      ? db
          .prepare(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} ORDER BY rowid`)
          .safeIntegers(true)
          .raw(true)
          .all()
          .map((row) => row.map((v) => (typeof v === 'bigint' ? `${v}n` : Buffer.isBuffer(v) ? `x${v.toString('hex')}` : v)))
      : [];
  }
  return out;
}

/** The column names a table has, in order (empty for a missing table). */
export function columnNames(db, table) {
  return db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid').all(table).map((c) => c.name);
}
