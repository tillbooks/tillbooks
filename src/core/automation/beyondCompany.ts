/**
 * (d) A rule acts in its own company (restore re-cut, 22.12.2026). The fire path pins `workspaceId`, which holds nothing where a
 * verb has no such field, or where what it writes is no company's although it has one. A rule in a restored bundle founded a
 * group over another company this way. `test/automation/rule-stays-in-its-company.test.mjs` reads the registry and the right
 * each verb names (`machine_scope`), so a verb added later goes red there. Refused by a reason of their own.
 */
export const ACTS_BEYOND_COMPANY: ReadonlySet<string> = new Set([
  // No `workspaceId`: the group writes name companies and install tables by their own ids, a portal token names its company.
  'group_set',
  'group_member_set',
  'group_setting_set',
  'group_grant_set',
  'group_chart_set',
  'group_account_set',
  'account_mapping_set',
  'group_rate_set',
  'ic_partner_set',
  // A46 K3: hands a document to another company, once and for good. The issue itself hands over by the company's own setting
  // (`group.ic_mirror`), whoever issues; a rule adds nothing to that.
  'ic_document_send',
  // The two answers to a partner: it reads them, and they stand for good.
  'ic_document_take',
  'ic_document_reject',
  'portal_resolve',
  // A template is offered to every company of the operator, so a rule that saves one speaks to all of them. Applying one stays a
  // rule action (G10 6b).
  'migration_save_map_template',
  // The support files of this computer (`machine_scope`): the error log every company writes to, whether one is kept, and the
  // report a person sends. A rule deleted another company's entries (critic J1).
  'set_diagnostics',
  'clear_diagnostics',
  'prepare_feedback',
]);

/** Is `verb` denied because it would act beyond the rule's own company, rather than for what it does there? */
export function actsBeyondCompany(verb: string): boolean {
  return ACTS_BEYOND_COMPANY.has(verb);
}
