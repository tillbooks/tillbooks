/**
 * «Datensatz» and «record» (the noun) are the database's words, not a person's: the app names the thing (Kontakt, Beleg,
 * Artikel) or says «hier». Read off every message file, so a new screen is held too. `Record` as a verb is fine.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Message files another branch owns today, by the number of their lines. They only go down. */
const LEFT: Record<string, number> = {
  'surfaces/Agent/messages.de-CH.json': 2, // the agent branch
  'surfaces/Agent/messages.en.json': 2,
  'surfaces/Bank/messages.de-CH.json': 1, // the owner's session
  'surfaces/Bank/messages.en.json': 2,
};

const JARGON = {
  'de-CH': /Datens[aä]tz/,
  // «On the record» and «keep a record» are plain English; these name a thing by its table.
  en: /\b(?:another|any|each|every|no|such|this|that|different|linked|multiple) records?\b|: "Records"|\b(?:the record behind|to the record")/i,
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return files(path);
    return /^(messages\.)?(de-CH|en)\.json$/.test(e.name) ? [path] : [];
  });
}

describe('no database words in the app', () => {
  it.each(['de-CH', 'en'] as const)('%s', (locale) => {
    const found: Record<string, number> = {};
    const lines: string[] = [];
    for (const path of files(SRC).filter((f) => f.endsWith(`${locale}.json`))) {
      const name = relative(SRC, path);
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!JARGON[locale].test(line)) continue;
        found[name] = (found[name] ?? 0) + 1;
        lines.push(`${name}: ${line.trim().slice(0, 140)}`);
      }
    }
    const over = lines.filter((l) => found[l.slice(0, l.indexOf(': '))] !== LEFT[l.slice(0, l.indexOf(': '))]);
    expect(over).toEqual([]);
  });
});
