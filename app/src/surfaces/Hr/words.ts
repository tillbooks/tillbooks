/**
 * The words for an engine code a Personal surface shows as a fact rather than as a refusal: a line's
 * warning (`sp-rule-*`), a history row's action. A code the catalogue does not word yet reads as the
 * code itself, never as a dot path, so a warning the engine adds later is still visible.
 */
import type { TParams } from '../../i18n';
import { hasMessage } from '../../components/states';

type Translate = (key: string, params?: TParams) => string;

export function warningText(t: Translate, code: string, params: { person?: string } = {}): string {
  const key = `spesen.warning.${code}`;
  return hasMessage(key) ? t(key, { person: params.person ?? '' }) : code;
}

export function historyText(t: Translate, action: string): string {
  const key = `spesen.history.action.${action}`;
  return hasMessage(key) ? t(key) : action;
}

export function categoryText(categories: ReadonlyMap<string, string>, id: string): string {
  return categories.get(id) ?? id;
}
