// The one statement download (A36 D-A36.3, section 4.3) through the real wire against the mock bank:
//   - BTD requests exactly EOP / CH / ZIP / camt.053 version 08, and refuses any other BTF;
//   - a multi-segment download reassembles to the exact ZIP container the bank served, every answer
//     verified against the PINNED X002 key; the result carries the bank's TransactionID;
//   - NO receipt at download time; the receipt goes only on the caller's explicit call, keyed by the
//     TransactionID, positive after a commit, negative after a failed one;
//   - the bank keeps offering the data until a positive receipt (a negative receipt, a lost answer or
//     no receipt at all re-offer it under a NEW TransactionID); raw codes for 090005 and friends;
//   - the call log shows no receipt before the caller's commit.

import test from 'node:test';
import assert from 'node:assert/strict';

import { STATEMENT_BTF, createEbicsWire } from '../../dist/ebics-wire/index.js';
import { checkZipContainer } from '../../dist/ebics-wire/protocol/zip.js';
import { activeChannel, feedFixtures, statementsZip } from './support/harness.mjs';

test('BTD sends exactly the EOP / CH / ZIP / camt.053 version 08 BTF', () => {
  const { bank, wire, connection } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  assert.equal(wire({ connection, orderType: 'BTD' }).ok, true);
  const init = bank.state.requests.find((r) => r.kind === 'BTD-INIT').xml;
  assert.match(
    init,
    /<BTDOrderParams><Service><ServiceName>EOP<\/ServiceName><Scope>CH<\/Scope><Container containerType="ZIP"><\/Container><MsgName version="08">camt\.053<\/MsgName><\/Service><\/BTDOrderParams>/,
  );
  assert.ok(!/DateRange/.test(init), 'no DateRange: a gap is filled by hand (A36 section 4.6)');
  assert.deepEqual({ ...STATEMENT_BTF }, { serviceName: 'EOP', scope: 'CH', containerType: 'ZIP', msgName: 'camt.053', msgVersion: '08' });
});

test('any other BTF is refused before a request is built (no camt.054, no version 04, no PSR/HAC)', () => {
  const { bank, wire, connection } = activeChannel();
  const before = bank.state.requests.length;
  for (const btf of [
    { serviceName: 'REP', msgName: 'camt.054' },
    { serviceName: 'EOP', msgName: 'camt.053', msgVersion: '04' },
    { serviceName: 'EOP', msgName: 'camt.052' },
    { serviceName: 'PSR', msgName: 'pain.002' },
    { serviceName: 'HAC', msgName: 'HAC' },
    { serviceName: 'EOP', msgName: 'camt.053', containerType: 'XML' },
  ]) {
    assert.equal(wire({ connection, orderType: 'BTD', btf }).reason, 'btf_refused', JSON.stringify(btf));
  }
  assert.equal(bank.state.requests.length, before, 'nothing reached the bank');
  // The same BTF spelled out in full is accepted.
  bank.offerStatements(statementsZip().bytes);
  assert.equal(wire({ connection, orderType: 'BTD', btf: { ...STATEMENT_BTF } }).ok, true);
});

test('a multi-segment download reassembles to the exact container; the TransactionID is the receipt handle', () => {
  const { bank, wire, connection } = activeChannel({ bank: { segmentBytes: 96 } });
  const { bytes, chain } = statementsZip({ n: 5, zip: { deflate: true, dataDescriptor: true } });
  bank.offerStatements(bytes);
  const res = wire({ connection, orderType: 'BTD' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(Buffer.from(res.responseBase64, 'base64'), bytes, 'byte-exact ZIP container');
  const [txId] = [...bank.state.transactions.keys()];
  assert.equal(res.transactionId, txId, 'the bank TransactionID, not a token the wire mints');
  const tx = bank.state.transactions.get(txId);
  assert.ok(tx.segments.length > 2, `served across ${tx.segments.length} segments`);
  assert.equal(tx.served, tx.segments.length, 'every segment fetched');
  assert.equal(bank.state.receipts.length, 0, 'NO receipt at download time');
  const zip = checkZipContainer(Buffer.from(res.responseBase64, 'base64'));
  assert.equal(zip.ok, true);
  assert.equal(zip.members.length, chain.length, 'data-descriptor members all present');
});

test('R0 feed fixtures: a sequence, a gap, a year turn and a split statement arrive byte for byte', () => {
  const { bank, wire, connection } = activeChannel();
  const fixtures = feedFixtures();
  for (const [name, fixture] of Object.entries(fixtures)) {
    bank.offerStatements(fixture.bytes);
    const res = wire({ connection, orderType: 'BTD' });
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
    assert.deepEqual(Buffer.from(res.responseBase64, 'base64'), fixture.bytes, name);
    assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId, receiptCode: 0 }).ok, true);
  }
  // The shapes the core's successor rule reads (A36 section 4.4), checked on the synthetic data itself.
  const seqs = (f) => f.statements.map((s) => [s.date, s.seq]);
  assert.deepEqual(seqs(fixtures.sequence), [['2026-12-29', 250], ['2026-12-30', 251]]);
  assert.equal(fixtures.sequence.statements[1].opening, fixtures.sequence.statements[0].closing, 'balances chain');
  assert.deepEqual(seqs(fixtures.gap), [['2026-12-29', 250], ['2026-12-31', 252]], 'number 251 is missing');
  assert.notEqual(fixtures.gap.statements[1].opening, fixtures.gap.statements[0].closing, 'and the balances do not chain');
  assert.deepEqual(seqs(fixtures.yearTurn), [['2026-12-31', 252], ['2027-01-01', 1], ['2027-01-02', 2]], 'number 1 after a year turn');
  const split = fixtures.split.bytes.toString('latin1');
  assert.match(split, /<MsgPgntn><PgNb>1<\/PgNb><LastPgInd>false<\/LastPgInd><\/MsgPgntn>/);
  assert.match(split, /<MsgPgntn><PgNb>2<\/PgNb><LastPgInd>true<\/LastPgInd><\/MsgPgntn>/);
  assert.match(split, /<SubTp><Cd>INTM<\/Cd><\/SubTp>/);
});

test('persist, then receipt: the call log shows no receipt before the caller commits', () => {
  const { bank, wire, connection } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  const res = wire({ connection, orderType: 'BTD' });
  assert.equal(res.ok, true);
  bank.note('commit'); // the core's durable commit of the container and its members
  const ack = wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId, receiptCode: 0 });
  assert.deepEqual(ack, { ok: true, responseBase64: '', transactionId: res.transactionId, codes: { technical: '011000', business: '000000' } });
  const kinds = bank.state.log.map((e) => (e.kind === 'NOTE' ? `NOTE:${e.label}` : e.kind));
  assert.ok(kinds.indexOf('NOTE:commit') < kinds.indexOf('RECEIPT'), `commit before receipt: ${kinds.join(' ')}`);
  assert.deepEqual(bank.state.receipts, [{ transactionId: res.transactionId, receiptCode: 0 }]);
  // The positive receipt closed the offer: nothing left.
  assert.deepEqual(wire({ connection, orderType: 'BTD' }), { ok: false, reason: 'bank_code', codes: { technical: '000000', business: '090005' }, phase: 'Initialisation' });
});

test('a negative receipt (failed commit) keeps the data on offer; the next BTD re-offers it under a new TransactionID', () => {
  const { bank, wire, connection } = activeChannel();
  const { bytes } = statementsZip();
  bank.offerStatements(bytes);
  const first = wire({ connection, orderType: 'BTD' });
  const nack = wire({ connection, orderType: 'BTD-ACK', transactionId: first.transactionId, receiptCode: 1 });
  assert.deepEqual(nack, { ok: true, responseBase64: '', transactionId: first.transactionId, codes: { technical: '011001', business: '000000' } });
  const again = wire({ connection, orderType: 'BTD' });
  assert.equal(again.ok, true);
  assert.notEqual(again.transactionId, first.transactionId, 'a new transaction');
  assert.deepEqual(Buffer.from(again.responseBase64, 'base64'), bytes, 'the same data again');
});

test('no receipt at all (a crash before it): the data is re-offered, nothing is lost', () => {
  const { bank, wire, connection } = activeChannel();
  const { bytes } = statementsZip();
  bank.offerStatements(bytes);
  assert.equal(wire({ connection, orderType: 'BTD' }).ok, true);
  const again = wire({ connection, orderType: 'BTD' });
  assert.equal(again.ok, true);
  assert.deepEqual(Buffer.from(again.responseBase64, 'base64'), bytes);
  assert.equal(bank.state.receipts.length, 0);
});

test('a dropped receipt answer is retryable: the transaction stays delivered until a verified answer', () => {
  const { bank, wire, connection } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  const res = wire({ connection, orderType: 'BTD' });
  bank.nextResponse('drop');
  const lost = wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId, receiptCode: 0 });
  assert.equal(lost.reason, 'transport_error');
  // The bank DID process it; the retry is answered 091101 (already closed), reported raw.
  const retry = wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId, receiptCode: 0 });
  assert.deepEqual([retry.reason, retry.codes], ['bank_code', { technical: '091101', business: '000000' }]);
  // After a verified answer the wire forgets the transaction.
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId, receiptCode: 0 }).reason, 'unknown_transaction');
});

test('a dropped download answer changes nothing: no container, no receipt, the data stays on offer', () => {
  const { bank, wire, connection } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  bank.nextResponse('drop');
  assert.equal(wire({ connection, orderType: 'BTD' }).reason, 'transport_error');
  assert.equal(wire({ connection, orderType: 'BTD' }).ok, true, 'the next sync gets it');
});

test('a receipt only for a TransactionID this wire delivered, and only with an explicit receipt code', () => {
  const { bank, wire, connection } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  const res = wire({ connection, orderType: 'BTD' });
  const before = bank.state.requests.length;
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: 'A'.repeat(32), receiptCode: 0 }).reason, 'unknown_transaction');
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId }).reason, 'invalid_request', 'no default polarity');
  assert.equal(wire({ connection, orderType: 'BTD-ACK', bodyBase64: Buffer.from('btd-statements-1').toString('base64') }).reason, 'invalid_request', 'an old ack token is refused');
  assert.equal(bank.state.requests.length, before, 'none of these reached the bank');
  // The TransactionID is case-insensitive hexBinary.
  assert.equal(wire({ connection, orderType: 'BTD-ACK', transactionId: res.transactionId.toLowerCase(), receiptCode: 0 }).ok, true);
});

test('bank codes come back raw with their phase: 090005, 090003, 091005, 091119, 091117, 091008', () => {
  const { bank, wire, connection } = activeChannel();
  assert.deepEqual(wire({ connection, orderType: 'BTD' }), { ok: false, reason: 'bank_code', codes: { technical: '000000', business: '090005' }, phase: 'Initialisation' });
  for (const codes of [
    { technical: '000000', business: '090003' },
    { technical: '091005', business: '000000' },
    { technical: '091119', business: '000000' },
    { technical: '091117', business: '000000' },
    { technical: '091008', business: '000000' },
  ]) {
    bank.nextCode('BTD', codes);
    assert.deepEqual(wire({ connection, orderType: 'BTD' }), { ok: false, reason: 'bank_code', codes, phase: 'Initialisation' });
  }
  // A transfer-phase code keeps its phase.
  const small = activeChannel({ bank: { segmentBytes: 64 } });
  small.bank.offerStatements(statementsZip({ n: 6 }).bytes);
  small.bank.nextCode('TRANSFER', { technical: '061099', business: '000000' });
  assert.deepEqual(small.wire({ connection: small.connection, orderType: 'BTD' }), {
    ok: false,
    reason: 'bank_code',
    codes: { technical: '061099', business: '000000' },
    phase: 'Transfer',
  });
});

test('a bank-key rotation: the old pin no longer verifies, so nothing is used (the core runs its HPB compare)', () => {
  const { bank, wire, connection, keystore } = activeChannel();
  bank.offerStatements(statementsZip().bytes);
  bank.rotateKeys();
  const res = wire({ connection, orderType: 'BTD' });
  // The bank answers 091008 to the stale digests, signed with its NEW key: under the old pin that is
  // an unverifiable answer, never a trusted code.
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'untrusted_response');
  assert.equal(res.detail, 'signature_invalid');
  assert.equal(res.codes, undefined, 'an unverified code is never reported');
  // After a restart (a cold wire), the pin gate's HPB learns the new keys, which do not hash to the pin.
  const cold = createEbicsWire({ keystore, http: bank.httpPort });
  const before = bank.state.requests.length;
  assert.deepEqual(cold({ connection, orderType: 'BTD' }), { ok: false, reason: 'bank_keys_unverified', detail: 'the bank keys do not hash to the pin' });
  assert.deepEqual(bank.state.requests.slice(before).map((r) => r.kind), ['HPB'], 'no BTD with unpinned keys');
});

test('without a pin, or with keys that do not hash to it, no authenticated order leaves the wire', () => {
  const { bank, wire, connection } = activeChannel();
  const before = bank.state.requests.length;
  const { bankKeyHashes: _pin, ...unpinned } = connection;
  assert.equal(wire({ connection: unpinned, orderType: 'BTD' }).reason, 'bank_keys_unverified');
  assert.equal(bank.state.requests.length, before, 'nothing sent without a pin');
  const wrongPin = { ...connection, bankKeyHashes: { ...connection.bankKeyHashes, authentication: '00'.repeat(32) } };
  const res = wire({ connection: wrongPin, orderType: 'BTD' });
  assert.equal(res.reason, 'bank_keys_unverified');
  assert.deepEqual(bank.state.requests.slice(before).map((r) => r.kind), ['HPB'], 'only the re-fetch of the keys, no BTD');
});
