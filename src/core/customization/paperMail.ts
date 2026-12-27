/**
 * US-A11.24: the text of the mails that carry a paper and have no Textbaustein of their own (Auftragsbestätigung,
 * Lieferschein, order to a supplier, receipt). It names the attached paper by the mail's subject, in the paper's language.
 */
import type { WorkspaceContext } from '../context.js';
import { companyNameOf } from './dispatch.js';

const WORDS: Readonly<Record<string, (paper: string, company: string) => string>> = {
  de: (paper, company) => `Guten Tag\n\nIm Anhang finden Sie: ${paper}.\n\nFreundliche Grüsse\n${company}`,
  fr: (paper, company) => `Bonjour\n\nVous trouverez en annexe : ${paper}.\n\nMeilleures salutations\n${company}`,
  it: (paper, company) => `Buongiorno\n\nIn allegato trova: ${paper}.\n\nCordiali saluti\n${company}`,
  en: (paper, company) => `Hello\n\nPlease find attached: ${paper}.\n\nKind regards\n${company}`,
};

export function paperMailBody(ctx: WorkspaceContext, locale: string, paper: string): string {
  return (WORDS[locale.slice(0, 2)] ?? WORDS['de']!)(paper, companyNameOf(ctx));
}
