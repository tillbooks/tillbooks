/**
 * G5: the bank accounts catalogue never names ZKB except in an explicit allowlist of ZKB-only keys, and
 * every allowlisted key is rendered only for a channel whose bank is ZKB. Both files carry every key.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const load = (loc: string): Record<string, unknown> => JSON.parse(readFileSync(join(here, `messages.${loc}.json`), 'utf8'));

function flatten(o: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    const key = prefix === '' ? k : `${prefix}.${k}`;
    if (typeof v === 'string') out[key] = v;
    else if (v !== null && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, key));
  }
  return out;
}

/** ZKB-only FACTS, not copy that happens to name a bank: each is rendered only when `bankName === 'ZKB'`. */
const ZKB_ONLY_KEYS: readonly string[] = ['channel.ebankingPickup'];

const EM = String.fromCharCode(0x2014);
const en = flatten(load('en'));
const de = flatten(load('de-CH'));

describe('the bank accounts catalogue is bank-neutral', () => {
  it('no value names ZKB, and no sentence calls a bank "ZKB" outside the allowlist', () => {
    for (const [loc, cat] of [['en', en], ['de-CH', de]] as const) {
      for (const [key, value] of Object.entries(cat)) {
        if (ZKB_ONLY_KEYS.includes(key)) continue;
        expect(value, `${loc} ${key}`).not.toMatch(/ZKB|Verbindungsparameter|Kantonalbank/);
      }
    }
  });

  it('every allowlisted key exists in both files and is gated on the ZKB bank name in the panel', () => {
    const panel = readFileSync(join(here, 'EbicsChannelPanel.tsx'), 'utf8');
    for (const key of ZKB_ONLY_KEYS) {
      expect(en[key], `en ${key}`).toBeTruthy();
      expect(de[key], `de-CH ${key}`).toBeTruthy();
      const uses = panel.split('\n').filter((l) => l.includes(`'${key}'`));
      expect(uses.length, key).toBeGreaterThan(0);
      for (const line of uses) expect(line, key).toMatch(/bank === 'ZKB'/);
    }
  });

  it('both locales carry exactly the same keys, and the same {params}', () => {
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
    const params = (s: string) => (s.match(/\{[A-Za-z]+\}/g) ?? []).sort();
    for (const key of Object.keys(en)) {
      // English words the bank with {bank}/{Bank}, de-CH with its case forms: compare the other params.
      const strip = (s: string) => params(s).filter((p) => !/^\{(bank|Bank|bankNom|bankAcc|bankDat)\}$/.test(p));
      expect(strip(de[key] as string), key).toEqual(strip(en[key] as string));
    }
  });

  it('every sentence that names the bank carries a bank param in its own language, and no em dash', () => {
    for (const [key, value] of Object.entries(en)) {
      expect(de[key], `de ${key}`).not.toContain(EM);
      expect(value, `en ${key}`).not.toContain(EM);
      expect(de[key], `de ${key}`).not.toMatch(/ß/);
    }
    const bankKeys = Object.keys(en).filter((k) => /\{(bank|Bank)\}/.test(en[k] as string) && !/\{(bank|Bank)\}/.test(de[k] as string));
    expect(bankKeys.length).toBeGreaterThan(20);
    for (const key of bankKeys) expect(de[key], `de ${key}`).toMatch(/\{(bankNom|bankAcc|bankDat)\}/);
  });
});
