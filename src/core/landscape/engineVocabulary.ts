/**
 * D253 rebuild (v2, paper critic B3): THE ENGINE VOCABULARY, the only words a masked copy keeps in a word-shaped
 * position (an enum column without a CHECK, a code, an actor handle, a JSON leaf under an enum or code key, a part
 * of a structured key).
 *
 * A shape that admits a word admits a name: the engine itself writes lowercase-folded names (`normalisedName`), a
 * camt counterparty arrives in capitals, a postal code is four digits. So a word is kept only when it is one the
 * ENGINE wrote before any book existed: a quoted string literal of the engine's own compiled code (`dist/core`,
 * `dist/api`, every `.js` file, read once per process), plus every `CHECK (col IN (...))` literal of the schema and
 * every key and enum value of the settings registry. A client's data cannot be in that set by construction; what a
 * client value can share with it is a generic word the engine uses itself (`open`, `bank`, `ZH`), which identifies
 * no one.
 *
 * Fails closed: when the compiled code cannot be read (a bundler that inlined it), the vocabulary is the CHECK
 * literals and the registry alone, and more is masked, never less.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

import { SETTINGS } from '../settings/registry.js';

/** A word worth keeping: no space, up to 48 characters, letters, digits and the separators engine words use. */
const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,47}$/;

/**
 * A word the vocabulary may hold: word-shaped, and with at most six digits in it. No engine word needs more, and a
 * sample in the code (an example AHV, phone or account number) must never become a word a copy keeps.
 */
function isVocabularyWord(v: string): boolean {
  if (!WORD_RE.test(v) || (v.match(/\d/g)?.length ?? 0) > 6) return false;
  // Code critic r1 MAJOR 2: an engine word is a lowercase-initial token (`open`, `bank_fee`, `de-CH`,
  // `application/pdf`) or an all-capitals code (`UST81`, `CRDT`, `ZH`); a Title-case word (`Max`, `Frei`, `Bern`,
  // `Bahnhofstrasse`) is data written into the code (a demo book, a fake list, a label) and never a word a copy keeps.
  return /^[a-z][A-Za-z0-9]*(?:[._:/+-][A-Za-z0-9]+)*$/.test(v) || /^[A-Z0-9][A-Z0-9._:/+-]*$/.test(v);
}

/**
 * Files whose literals are DATA, not engine vocabulary: the demo and seed books, the fake values of a masked copy,
 * fixtures and samples (code critic r1 MAJOR 2). Their words never enter the vocabulary.
 */
const DATA_FILE_RE = /(^|[\\/])(demo[^/\\]*|[^/\\]*seed[^/\\]*|[^/\\]*fixture[^/\\]*|[^/\\]*sample[^/\\]*|pseudonyms)\.js$/i;

let cached: ReadonlySet<string> | undefined;
let cachedIds: ReadonlySet<string> | undefined;

function harvest(dir: string, into: Set<string>, ids?: Set<string>): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      harvest(p, into, ids);
      continue;
    }
    if (!name.endsWith('.js')) continue;
    // A data file (demo, seed, fixture, sample, fakes) contributes only snake-case ids the engine seeds
    // (`rule_vat_reminder`): never a name, a town or a label.
    const dataFile = DATA_FILE_RE.test(p);
    let src: string;
    try {
      src = readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    for (const m of src.matchAll(/'((?:[^'\\\n]|\\.){1,48})'|"((?:[^"\\\n]|\\.){1,48})"|`([^`\\$\n]{1,48})`/g)) {
      const v = m[1] ?? m[2] ?? m[3];
      if (v !== undefined && isVocabularyWord(v) && (!dataFile || /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(v))) into.add(v);
    }
    // Property names of the CODE only (security review): comments and every string, template and regex literal are
    // stripped first, so no word of prose or of a description counts; then only a name in a property position is
    // taken (`.name`, `name:`, `{ name,` / `, name }`), the keys the engine reads and writes.
    if (ids !== undefined && !dataFile) {
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
        .replace(/(?<=[=(,:!&|?{}\[;]\s*)\/(?:[^/\\\n]|\\.)+\/[a-z]*/g, '""');
      for (const m of code.matchAll(/\.\s*([a-z][A-Za-z0-9_]{0,63})\b|\b([a-z][A-Za-z0-9_]{0,63})\s*:(?!:)|[{,]\s*([a-z][A-Za-z0-9_]{0,63})\s*(?=[,}])/g)) {
        const id = m[1] ?? m[2] ?? m[3];
        if (id !== undefined) ids.add(id);
      }
    }
  }
}

/** The words of the engine's compiled code and its settings registry (cached for the process). */
export function engineWords(): ReadonlySet<string> {
  if (cached !== undefined) return cached;
  const out = new Set<string>();
  // This module sits at `<dist>/core/landscape/engineVocabulary.js`.
  const here = dirname(fileURLToPath(import.meta.url));
  const core = join(here, '..');
  const ids = new Set<string>();
  harvest(core, out, ids);
  harvest(join(core, '..', 'api'), out, ids);
  cachedIds = ids;
  for (const def of SETTINGS) {
    out.add(def.key);
    const schema = def.schema as { type?: string; values?: readonly unknown[] };
    if (schema.type === 'enum' && Array.isArray(schema.values)) for (const v of schema.values) if (typeof v === 'string' && isVocabularyWord(v)) out.add(v);
  }
  cached = out;
  return out;
}

/** Every `CHECK (col IN ('a', ...))` literal of the schema in `db`. */
export function checkWords(db: Database.Database): ReadonlySet<string> {
  const out = new Set<string>();
  const rows = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL").all() as { sql: string }[];
  for (const r of rows) {
    for (const m of r.sql.matchAll(/\bIN\s*\(([^)]*)\)/gi)) {
      for (const lit of (m[1] as string).matchAll(/'((?:[^']|'')*)'/g)) out.add((lit[1] as string).replace(/''/g, "'"));
    }
  }
  return out;
}

/** The vocabulary of one copy: the engine's words and the schema's CHECK literals. */
export function copyVocabulary(db: Database.Database): ReadonlySet<string> {
  return new Set([...engineWords(), ...checkWords(db)]);
}

/**
 * The JSON keys a masked copy keeps (security review): every word of the vocabulary plus every lowercase-initial
 * identifier of the engine's compiled code (the properties it reads and writes: `debtorEmail`, `tariffCode`). A key a
 * client typed (`{"qwerzfrau": ...}`) is in neither and is replaced.
 */
export function engineIdentifiers(): ReadonlySet<string> {
  engineWords();
  return new Set([...(cachedIds ?? []), ...(cached ?? [])]);
}
