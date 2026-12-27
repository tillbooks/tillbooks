/** D03 US-D03.40: a proposal that takes back lines of a Lieferschein never reads like one on the whole note. Invented data. */
import { describe, expect, it } from 'vitest';
import de from './messages.de-CH.json';
import { argumentRows } from './vorschlagDetails';

const t = ((key: string) => key) as never;
const base = { deliveryNoteId: 'dn_1', reason: 'Falsch gepackt' };

describe('delivery_note_reverse on the card', () => {
  it('names the lines in words, else how many, and nothing for the whole note', () => {
    const row = (args: Record<string, unknown>, names = {}) => argumentRows(t, 'de-CH', args, names).find((r) => r.key === 'dnLineIds')?.value;
    expect(row({ ...base, dnLineIds: ['dnline_2'] }, { dnLineIds: '3 × Wandbrett' })).toBe('3 × Wandbrett');
    expect(row({ ...base, dnLineIds: ['dnline_2', 'dnline_3'] })).toBe('2');
    expect(row(base)).toBeUndefined();
  });

  it('has a label of its own', () => {
    expect(JSON.stringify(de)).toContain('"dnLineIds":"Nur diese Positionen"');
  });
});
