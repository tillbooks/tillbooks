import { useOnLines } from '../../components/TableList';
import { useT } from '../../i18n';
import { typeKey, type DocumentType } from './model';

/**
 * A document's number in a list. A draft has none and says so quietly; on two lines, where the state «Entwurf» stands in the
 * same row, it says its kind instead.
 */
export function DocumentNumber({ number, type }: { number: string | null; type: DocumentType }) {
  const t = useT();
  const lines = useOnLines();
  if (number !== null) return <span className="t-num documents-number">{number}</span>;
  return <span className="documents-number documents-number--none">{lines ? t(typeKey(type)) : t('document.draftNumber')}</span>;
}
