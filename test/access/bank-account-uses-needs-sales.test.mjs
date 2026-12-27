/** `bank_account_uses` and `list_invoice_accounts` name customers, so the right to the books alone does not open them. Invented names only. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

test('the reads that name customers beside a bank account need the books and the sales', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let n = 0;
  const seat = (capabilities) => {
    n += 1;
    const role = getAction('define_role').run(deps, { workspaceId, name: `Rolle ${n}`, capabilities, idempotencyKey: `r${n}` });
    assert.equal(role.ok, true, JSON.stringify(role));
    const email = `person${n}@muster.example`;
    const invite = getAction('invite_member').run(deps, { workspaceId, email, role: role.roleId, idempotencyKey: `i${n}` });
    assert.equal(invite.ok, true, JSON.stringify(invite));
    // Who a person is served as is known only once the invite is accepted, so it is asked for on every call.
    const who = () => {
      const id = resolveServedActor(deps.store, email);
      return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
    };
    assert.equal(getAction('accept_invite').run(who(), { token: invite.token }).ok, true);
    return (verb, input = {}) => getAction(verb).run(who(), { workspaceId, ...input });
  };
  const books = seat(['read_books']);
  const both = seat(['read_books', 'read_sales']);
  assert.equal(books('bank_account_uses', { bankAccountId: 'none' }).error, 'permission_denied');
  assert.equal(books('list_invoice_accounts').error, 'permission_denied');
  const balances = books('bank_account_balances');
  assert.equal(balances.ok, true, JSON.stringify(balances));
  assert.equal(both('bank_account_uses', { bankAccountId: 'none' }).error, 'bank_account_not_found');
  assert.equal(both('list_invoice_accounts').ok, true);
});
