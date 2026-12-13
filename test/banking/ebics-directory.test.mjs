// A36: the static, in-package EBICS bank directory (US-A36.4). Proves it matches on name and BIC,
// folds diacritics, returns an empty array (never an error) on no hit, marks every fee note
// verified:false, ships null per-contract host fields (never a fabricated prefill), and imports NO
// network client (the E05 offline stance, tripwire 6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { lookupBankDirectoryData, BANK_DIRECTORY, bankKeyHashSource } from '../../dist/core/banking/ebics/banks.js';

test('substring and BIC match, with diacritic folding', () => {
  assert.ok(lookupBankDirectoryData('UBS').some((b) => b.bic === 'UBSWCHZH80A'));
  assert.ok(lookupBankDirectoryData('postfinance').some((b) => b.bic === 'POFICHBEXXX'));
  // BIC match
  assert.ok(lookupBankDirectoryData('ZKBKCHZZ80A').some((b) => b.names.includes('ZKB')));
  // Diacritic fold: an ASCII query finds the umlaut name
  assert.ok(lookupBankDirectoryData('zurcher').some((b) => b.bic === 'ZKBKCHZZ80A'));
});

test('an empty query lists the whole set; a no-hit query is an empty array, not an error', () => {
  assert.equal(lookupBankDirectoryData('').length, BANK_DIRECTORY.length);
  const none = lookupBankDirectoryData('no-such-bank-xyz');
  assert.ok(Array.isArray(none));
  assert.equal(none.length, 0);
});

test('every fee note is structurally verified:false', () => {
  for (const b of BANK_DIRECTORY) {
    assert.equal(b.feeNote.verified, false, `${b.bic} fee note must be unverified`);
    assert.equal(typeof b.feeNote.asOf, 'string');
    assert.ok(b.names.length > 0 && typeof b.bic === 'string');
  }
});

// Only an entry with a recorded public source carries host data (never a fabricated prefill).
const HOST_SOURCES = { ZKBKCHZZ80A: { hostUrl: 'https://ebicsweb.zkb.ch/ebicsweb', hostId: 'ZKBKCHZZ' } };

test('only entries with a recorded public source carry host data; every other bank stays null', () => {
  for (const b of BANK_DIRECTORY) {
    const known = HOST_SOURCES[b.bic];
    assert.equal(b.hostUrl, known?.hostUrl ?? null, `${b.bic} hostUrl`);
    assert.equal(b.hostId, known?.hostId ?? null, `${b.bic} hostId`);
  }
});

test('no entry carries a key hash, and keyHashSource is a localized pointer only', () => {
  for (const b of BANK_DIRECTORY) {
    const json = JSON.stringify(b);
    assert.equal(/(?:[0-9A-Fa-f]{2}[ :]){7}[0-9A-Fa-f]{2}/.test(json), false, `${b.bic} must hold no byte-pair hash`);
    assert.equal(/[0-9a-fA-F]{32,}/.test(json), false, `${b.bic} must hold no long hex string`);
    if (b.keyHashSource !== undefined) {
      assert.ok(b.keyHashSource.en.length > 0 && b.keyHashSource['de-CH'].length > 0);
      assert.equal(/\u2014/.test(b.keyHashSource.en + b.keyHashSource['de-CH']), false);
    }
  }
  const zkb = BANK_DIRECTORY.find((b) => b.bic === 'ZKBKCHZZ80A');
  assert.ok(zkb?.keyHashSource, 'ZKB names where its hashes are published');
});

test('bankKeyHashSource follows the connection host, null for an unknown bank', () => {
  assert.ok(bankKeyHashSource({ hostId: 'ZKBKCHZZ', hostUrl: 'https://ebicsweb.zkb.ch/ebicsweb' }));
  assert.equal(bankKeyHashSource({ hostId: 'PARTNERHOST', hostUrl: 'https://ebics.example.test/x' }), null);
});

test('the directory module graph imports no network client (offline, tripwire 6)', () => {
  // Scan the compiled banks.js source for any network import: this module must never open a socket.
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, '../../dist/core/banking/ebics/banks.js'), 'utf8');
  for (const forbidden of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dgram', 'fetch(', 'XMLHttpRequest']) {
    assert.equal(src.includes(forbidden), false, `banks.js must not reference ${forbidden}`);
  }
});
