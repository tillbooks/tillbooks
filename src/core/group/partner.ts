/**
 * A46 K2 (US-A46.90): the partner rows of the group (`ic_partner`): which company's contact stands for which member,
 * and the default expense account a receiver's mirrored drafts arrive coded to.
 *
 * A group row, written by `ic_partner_set` (`group.managers`, and `manage_master_data` in the company whose row it is,
 * judged at the door by the resolver). The account is looked up through `gctx.read` (`accounts`): one `audit_log`
 * row in that company, never a write there. So is the company's own contact for the partner (US-A46.81, `contact`): the
 * group row keeps its id, the group's answers never say it (`groupFactsOf` answers it in the company's own seat). The receiver's take (K3) reads it in its own seat through
 * `groupFactsOf`.
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { GroupCtx } from './groupCtx.js';
import type { PartnerRow } from './port.js';
import { idRefusal } from './resolve.js';
import { memberDuring } from './structure.js';
import { needDepth } from './settings.js';

/**
 * The partner rows in force (the highest seq per company and partner), canonical: no seq, set_by or at, and no contact
 * id: that is the company's own record (resolve on read after a merge, read only in its seat by `groupFactsOf`).
 */
export function partnersAnswer(rows: readonly PartnerRow[]): { companyWorkspaceId: string; partnerCompanyId: string; defaultExpenseAccount: string | null }[] {
  return latestPartners(rows).map((r) => ({
    companyWorkspaceId: r.companyWorkspaceId,
    partnerCompanyId: r.partnerCompanyId,
    defaultExpenseAccount: r.defaultExpenseAccount,
  }));
}

/** The rows in force: the last one per company and partner. */
function latestPartners(rows: readonly PartnerRow[]): PartnerRow[] {
  const latest = new Map<string, PartnerRow>();
  for (const r of rows) latest.set(`${r.companyWorkspaceId}|${r.partnerCompanyId}`, r);
  return [...latest.values()];
}

/** `ic_partner_set`: a company's row for one partner member; `defaultExpenseAccount` or `contactId` null clears it. */
export function icPartnerSet(gctx: GroupCtx, input: Record<string, unknown>): Result {
  const depth = needDepth(gctx, 'intercompany');
  if (depth !== undefined) return depth;
  const company = input.companyWorkspaceId as string;
  const partner = input.partnerCompanyId;
  if (typeof partner !== 'string' || partner.length === 0) return err('invalid_input', { field: 'partnerCompanyId' });
  const history = gctx.port.history(gctx.groupId);
  const today = gctx.today();
  // A partner is another member of the group (US-A46.81): a company outside it, or the company itself, is no partner.
  if (partner === company || !memberDuring(history, partner, today, today) || !memberDuring(history, company, today, today)) {
    return err('unknown_partner', { field: 'partnerCompanyId' });
  }
  const current = gctx.port
    .partners(gctx.groupId)
    .filter((r) => r.companyWorkspaceId === company && r.partnerCompanyId === partner)
    .at(-1);
  const accountIn = input.defaultExpenseAccount === undefined ? (current?.defaultExpenseAccount ?? null) : input.defaultExpenseAccount;
  if (accountIn !== null && (typeof accountIn !== 'string' || accountIn.length === 0)) return err('invalid_input', { field: 'defaultExpenseAccount' });
  const contactIn = input.contactId === undefined ? (current?.contactId ?? null) : input.contactId;
  if (contactIn !== null && (typeof contactIn !== 'string' || contactIn.length === 0)) return err('invalid_input', { field: 'contactId' });
  let companiesRead = 0;
  if (typeof input.contactId === 'string') {
    const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies: [company], readers: ['contact'] });
    const member = opened.ok ? opened.answer.admitted[0] : undefined;
    if (member === undefined) return idRefusal();
    companiesRead += 1;
    const found = member.contact(input.contactId);
    // A contact merged into another one is linked by the one that lives.
    if (!found.ok || found.mergedFrom !== undefined || (found.contact as { archived?: boolean }).archived === true) return err('not_found', { field: 'contactId', contactId: input.contactId });
    // Nothing new hangs on an erased contact (US-C00.6): a group verb does not pass the door that asks everywhere else.
    // What stood for this very partner before may be sent along or set again: its credit note still has to find the way.
    const before = gctx.port.partners(gctx.groupId).some((r) => r.companyWorkspaceId === company && r.partnerCompanyId === partner && r.contactId === input.contactId);
    if ('erased' in found && !before) return err('contact_erased', { field: 'contactId', contactId: input.contactId });
    // One contact stands for one partner (US-A46.81 Boundary), or an invoice to it would have two addressees.
    const taken = latestPartners(gctx.port.partners(gctx.groupId)).some((r) => r.companyWorkspaceId === company && r.partnerCompanyId !== partner && r.contactId === input.contactId);
    if (taken) return err('invalid_input', { field: 'contactId', reason: 'contact_of_another_partner' });
  }
  if (accountIn !== null) {
    const opened = gctx.read({ groupId: gctx.groupId, actor: gctx.actor, identitySource: gctx.identitySource, companies: [company], readers: ['accounts'] });
    const member = opened.ok ? opened.answer.admitted[0] : undefined;
    if (member === undefined) return idRefusal();
    companiesRead += 1;
    const listed = member.accounts();
    const accounts = listed.ok ? (listed.accounts as { number: string; archived: boolean }[]) : [];
    if (!accounts.some((a) => a.number === accountIn && !a.archived)) return err('not_found', { field: 'defaultExpenseAccount', number: accountIn });
  }
  const answer = { companyWorkspaceId: company, partnerCompanyId: partner, defaultExpenseAccount: accountIn, contactLinked: contactIn !== null };
  if (current !== undefined && current.defaultExpenseAccount === accountIn && current.contactId === contactIn) return ok({ partner: answer, unchanged: true, companiesRead });
  gctx.port.insertPartner(gctx.groupId, {
    companyWorkspaceId: company,
    partnerCompanyId: partner,
    contactId: contactIn,
    defaultExpenseAccount: accountIn,
    setBy: gctx.actor,
    at: gctx.clock.now(),
  });
  return ok({ partner: answer, unchanged: false, companiesRead });
}
