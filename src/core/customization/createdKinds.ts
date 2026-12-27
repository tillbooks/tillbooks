/** The verbs whose answer may name an empty compulsory own field, by the kind of record they make. */
export const KIND_CREATED_BY: Readonly<Record<string, string>> = {
  create_contact: 'contact',
  project_create: 'project',
  project_duplicate: 'project',
  project_from_quote: 'project',
  create_vendor_bill: 'vendor_bill',
  record_expense: 'vendor_bill',
  correct_vendor_bill: 'vendor_bill',
  create_document: 'document',
  convert_document: 'document',
  duplicate_document: 'document',
  quotes_convert: 'document',
  quotes_revise: 'document',
};
