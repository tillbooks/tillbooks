/** The kind of a new document. It is made with it, so it can be chosen only before the first entry is stored. */
import { Select } from '../../../components/Select';
import { useT } from '../../../i18n';
import { DOCUMENT_TYPES, typeKey } from '../model';
import { usePage } from './pageContext';

export function KindPicker() {
  const t = useT();
  const { draft, type } = usePage();
  return (
    <Select
      value={type}
      onChange={(kind) => draft.store.setKind(kind, t(kind === 'quote' ? 'beleg.validUntil' : 'beleg.dueDate'))}
      options={DOCUMENT_TYPES.map((k) => ({ value: k, label: t(typeKey(k)) }))}
      ariaLabel={t('document.column.type')}
    />
  );
}
