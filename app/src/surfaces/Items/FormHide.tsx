/** The groups of the item form a person may hide for themselves (G23, `forms.hidden_groups`), one checkbox each. Both item pages draw it in their gear. */
import { useI18n } from '../../i18n';
import { usePref } from '../../lib/prefs';
import type { ItemForm } from './ItemEditor';

type Hidden = Record<string, string[]>;

export function useHiddenGroups(): { mine: readonly string[]; hide: (key: string, on: boolean) => void } {
  const [stored, store] = usePref<Hidden>('forms.hidden_groups');
  const mine = (stored as Hidden | undefined)?.item ?? [];
  // On what is stored by then: the map holds the groups of every form.
  const hide = (key: string, on: boolean) =>
    void store((all) => {
      const others = ((all as Hidden | undefined)?.item ?? []).filter((k) => k !== key);
      return { ...all, item: on ? [...others, key] : others };
    });
  return { mine, hide };
}

export function hideableGroups(form: ItemForm | null): ItemForm['groups'] {
  return (form?.groups ?? []).filter((g) => g.personMayHide && g.hiddenBy !== 'workspace' && g.hiddenBy !== 'standard');
}

export function FormHide({ groups }: { groups: ItemForm['groups'] }) {
  const { t, locale } = useI18n();
  const { mine, hide } = useHiddenGroups();
  return (
    <div role="group" aria-label={t('forms.editor.gear')} className="item-form-hide">
      {groups.map((g) => (
        <label key={g.key} className="item-checkbox">
          <input type="checkbox" checked={!mine.includes(g.key)} onChange={(event) => hide(g.key, !event.target.checked)} />
          <span>{locale === 'en' ? g.label.en : g.label['de-CH']}</span>
        </label>
      ))}
    </div>
  );
}
