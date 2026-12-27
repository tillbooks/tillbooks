/**
 * «Agent fragen» (P3, P13): the one place the Studio asks the agent, opened with what this is about, so the person only
 * types the question. The same way the bank and Pendenzen ask. Outside the shell there is nobody to ask, and no button.
 */
import { useKeyboardOptional } from '../../../app/keyboard';
import { VOCABULARY } from '../../../components/icons';
import { formatMoney, useT } from '../../../i18n';
import { typeKey, type DocumentType } from '../model';
import { Ib } from './parts';

const AgentGlyph = VOCABULARY.agent.glyph;

export interface Asked {
  type: DocumentType;
  number: string | null;
  customer: string | null;
  totalMinor: number | null;
  currency: string;
  line?: { n: number; name: string };
}

export function useAsked(): (about: Asked) => string {
  const t = useT();
  return ({ type, number, customer, totalMinor, currency, line }) => {
    const what = number === null ? t('beleg.agent.draft', { type: t(typeKey(type)) }) : `${t(typeKey(type))} ${number}`;
    const parts = [what, customer, totalMinor === null ? null : formatMoney(totalMinor, currency), line === undefined ? null : t('beleg.agent.line', { n: line.n, name: line.name })];
    return `${parts.filter((p) => p !== null && p !== '').join(', ')}: `;
  };
}

export function AskAgent({ about }: { about: Asked }) {
  const t = useT();
  const keyboard = useKeyboardOptional();
  const words = useAsked();
  if (keyboard === null) return null;
  return (
    <Ib name={t('beleg.agent.ask')} className="beleg-ask" onClick={() => keyboard.openPalette(words(about))}>
      <AgentGlyph size={16} />
    </Ib>
  );
}
