// @ts-nocheck
// D243 R01 ka-use-register-cash: the Kasse as a money account. SYNTHETIC DATA ONLY: every name and IBAN is
// invented for this suite (the IBAN is the published PostFinance sample).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { ensureRegister, listRegisters, moneyLedgerAccountIds, resolveRegister } from '../../dist/core/cash/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
const human = (deps) => ({ ...deps, actor: 'studio' });

function world(name = 'Beispiel Laden GmbH') {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name);
  return { deps, workspaceId, accId, h: human(deps), ctx: makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids }) };
}

test('every book has one implicit Kasse on 1000 until a write stores it', () => {
  const t = world();
  const res = call(t.h, t.workspaceId, 'list_cash_registers');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.registers.length, 1);
  assert.equal(res.baseCurrency, 'CHF', 'the currency takings and counter sales are answered in, for who may read the Kassen only');
  const [k] = res.registers;
  assert.equal(k.id, 'default');
  assert.equal(k.implicit, true);
  assert.equal(k.ledgerAccountNumber, '1000');
  assert.equal(k.ledgerAccountId, t.accId('1000'));
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM cash_register').get().n, 0, 'a read never writes');
});

test('ensureRegister stores the default once (idempotent) and resolves it by id afterwards', () => {
  const t = world();
  const a = ensureRegister(t.ctx, undefined);
  const b = ensureRegister(t.ctx, 'default');
  assert.equal(a.implicit, false);
  assert.equal(a.id, b.id);
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM cash_register WHERE workspace_id = ?').get(t.workspaceId).n, 1);
  assert.equal(resolveRegister(t.ctx, a.id).id, a.id);
  assert.equal(listRegisters(t.ctx)[0].implicit, false);
});

test('the money-account rule is the Bankkonten plus the Kassen, and never 1200 or 1500', () => {
  const t = world();
  assert.equal(call(t.h, t.workspaceId, 'create_bank_account', { name: 'Geschäftskonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: t.accId('1020'), idempotencyKey: 'ba-1' }).ok, true);
  const money = moneyLedgerAccountIds(t.ctx);
  assert.equal(money.has(t.accId('1000')), true);
  assert.equal(money.has(t.accId('1020')), true);
  assert.equal(money.has(t.accId('1200')), false);
  assert.equal(money.has(t.accId('1500')), false);
});

test('§H-TENANT: another workspace never sees or resolves this Kasse', () => {
  const t = world();
  const mine = ensureRegister(t.ctx, undefined);
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Firma AG', 'ws-2');
  const otherCtx = makeContext(t.deps.store, { workspaceId: other, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
  const res = resolveRegister(otherCtx, mine.id);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'register_not_found');
  assert.equal(listRegisters(otherCtx)[0].id, 'default');
});
