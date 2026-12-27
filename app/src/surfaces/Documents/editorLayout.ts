/**
 * Which editor a draft opens in (D311 point 2): the person's own choice, else what an admin set for the company.
 * `null` while the company's word is not in yet: an editor that opened and then changed would lose the first keystroke.
 */
import { usePref } from '../../lib/prefs';
import { useSettingsCatalog } from '../../lib/settings-index';

export type EditorLayout = 'page' | 'classic';
export const LAYOUT_PREF = 'documents.editor_layout';

const known = (value: unknown): EditorLayout | null => (value === 'page' || value === 'classic' ? value : null);

export function useEditorLayout(workspaceId: string | null): EditorLayout | null {
  const [own] = usePref<string>(LAYOUT_PREF);
  const { catalog, error } = useSettingsCatalog(workspaceId);
  const chosen = known(own);
  if (chosen !== null) return chosen;
  if (catalog === null && error === null) return null;
  return known(catalog?.settings.find((s) => s.key === 'documents.editor_layout_default')?.value) ?? 'page';
}
