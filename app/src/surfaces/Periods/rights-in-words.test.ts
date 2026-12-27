import { describe, expect, it } from 'vitest';

import { CAP } from '../../lib/capabilities';
import checklistsDe from '../Checklists/messages.de-CH.json';
import checklistsEn from '../Checklists/messages.en.json';
import journalDe from '../Journal/messages.de-CH.json';
import journalEn from '../Journal/messages.en.json';
import membersDe from '../Members/messages.de-CH.json';
import periodsDe from './messages.de-CH.json';
import periodsEn from './messages.en.json';

/** Every string of a message file with its key path. */
function strings(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => strings(value, path === '' ? key : `${path}.${key}`));
}

/** The rights whose key is no ordinary word: `manage_periods`, `vat_file`, `landscape.manage`. */
const RAW_KEYS = Object.values(CAP).filter((key) => /[_.]/.test(key));

describe('a missing right is named in words, never by its key', () => {
  it.each([
    ['Periods de-CH', periodsDe],
    ['Periods en', periodsEn],
    ['Checklists de-CH', checklistsDe],
    ['Checklists en', checklistsEn],
    ['Journal de-CH', journalDe],
    ['Journal en', journalEn],
  ])('%s', (_name, messages) => {
    expect(RAW_KEYS.length).toBeGreaterThan(10);
    const raw = strings(messages).filter(([, text]) => RAW_KEYS.some((key) => new RegExp(`(^|[^\\w])${key.replace('.', '\\.')}([^\\w]|$)`).test(text)) || /\(post\)|Recht post\b|the post right/.test(text));
    expect(raw).toEqual([]);
  });

  it('the names are the ones the Zugriff page shows', () => {
    expect(checklistsDe.checklists.needsPeriods).toContain(`«${membersDe.capability.manage_periods}»`);
    expect(checklistsDe.checklists.needsFile).toContain(`«${membersDe.capability.vat_file}»`);
    expect(checklistsDe.checklists.needsPost).toContain(`«${membersDe.capability.post}»`);
    expect(checklistsDe.checklists.denied.read).toContain(`«${membersDe.capability.read_books}»`);
    expect(journalDe.archive.requiresReadBooks).toContain(`«${membersDe.capability.read_books}»`);
    expect(journalDe.archive.err.purgeDenied).toContain(`«${membersDe.capability.purge_archive}»`);
    expect(periodsDe.accruals.noPost).toContain(`«${membersDe.capability.post}»`);
  });
});
