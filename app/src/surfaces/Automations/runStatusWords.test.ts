/**
 * Every status the engine can write on a run has a word in both languages, so the Verlauf never
 * shows a raw key such as automation.runStatus.waiting. The list is read from the engine's own
 * source: a status added there turns this red until it has its words.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import de from './messages.de-CH.json';
import en from './messages.en.json';

function engineStatuses(): string[] {
  const source = readFileSync(resolve(__dirname, '../../../../src/core/automation/fire.ts'), 'utf8');
  const list = /export const RUN_STATUSES[^=]*=\s*\[([^\]]*)\]/.exec(source);
  if (!list) throw new Error('RUN_STATUSES not found in the engine');
  return [...list[1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('Automations, the words of a run status', () => {
  it('reads the list from the engine, the two new ones included', () => {
    const statuses = engineStatuses();
    expect(statuses).toContain('waiting');
    expect(statuses).toContain('cancelled');
    expect(statuses).toContain('ok');
  });

  it.each([['de-CH', de], ['en', en]] as const)('has a word for every status in %s', (_name, messages) => {
    const words = (messages as { automation: { runStatus: Record<string, string> } }).automation.runStatus;
    const missing = engineStatuses().filter((status) => typeof words[status] !== 'string' || words[status]!.trim() === '');
    expect(missing).toEqual([]);
  });
});
