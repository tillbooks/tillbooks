/**
 * G23 (D230), Formulare (`/forms`, a page of the Einstellungen area Firma): the workspace's form per record kind.
 * One list per form: its field groups in order, each with Ausblenden / Einblenden and, under Mehr, Nach oben /
 * Nach unten (Alt+Pfeil too); each field with Pflicht and, where the form allows one, its Vorbelegung. Speichern
 * writes the whole layout (`forms_set`); Auf Standard zurück removes it (`forms_reset`); Änderungen opens the
 * history (`forms_history`).
 *
 * WHAT THIS PAGE EDITS IS THE WORKSPACE'S FORM. A person's own hiding lives in the gear of the form itself
 * (the Artikel editor) and never shows here. A locked group (it holds a field the form always asks for) cannot
 * be hidden; a group holding a required field cannot be hidden until the field is optional again. Both say so
 * on hover, never in a sentence on the page (low cognitive load).
 *
 * Five states: the skeleton while `forms_get` is in flight; the read error with Erneut versuchen; the form;
 * the padlock without `read_master_data`; read-only controls without `manage_settings`.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';

import { useI18n } from '../../i18n';
import { formatDate } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { DetailDrawer } from '../../components/DetailDrawer';
import { ActionFeedback } from '../../components/ActionFeedback';
import './Forms.css';

type Text = { en: string; 'de-CH': string };

export interface FormLayoutDto {
  order: string[];
  hidden: string[];
  required: string[];
  prefill: Record<string, string>;
  /** D228 point 8: off-by-default groups this workspace switches on. */
  shown?: string[];
}

export interface ResolvedFieldDto {
  key: string;
  label: Text;
  alwaysRequired: boolean;
  requirable: boolean;
  prefillValues: readonly string[] | null;
}

export interface ResolvedGroupDto {
  key: string;
  label: Text;
  locked: boolean;
  /** Off in the standard layout (D228 point 8); shown only when the workspace switches it on. */
  defaultHidden?: boolean;
  fields: ResolvedFieldDto[];
}

export interface ResolvedFormDto {
  entityKind: string;
  label: Text;
  groups: ResolvedGroupDto[];
  workspace: { layout: FormLayoutDto; updatedAt: string; updatedBy: string } | null;
  stale: string[];
}

interface FormChangeDto {
  id: string;
  kind: 'set' | 'reset';
  actor: string;
  at: string;
  via: string;
}

/**
 * The editable state of one form: the order, the groups that are OFF on screen, the required fields, the prefill.
 * `hidden` is what the person sees switched off; `defaults` names the groups the standard keeps off (D228 point 8),
 * so `layoutOf` writes a standard-off group that is on as `shown`, and a standard-on group that is off as `hidden`.
 */
export interface Draft {
  order: string[];
  hidden: Set<string>;
  required: Set<string>;
  prefill: Record<string, string>;
  defaults: Set<string>;
}

export function draftOf(form: ResolvedFormDto): Draft {
  const l = form.workspace?.layout;
  const defaults = new Set(form.groups.filter((g) => g.defaultHidden === true).map((g) => g.key));
  const shown = new Set(l?.shown ?? []);
  return {
    order: form.groups.map((g) => g.key),
    hidden: new Set([...(l?.hidden ?? []), ...[...defaults].filter((k) => !shown.has(k))]),
    required: new Set(l?.required ?? []),
    prefill: { ...(l?.prefill ?? {}) },
    defaults,
  };
}

/** The layout `forms_set` takes for a draft. */
export function layoutOf(d: Draft): FormLayoutDto {
  return {
    order: [...d.order],
    hidden: [...d.hidden].filter((k) => !d.defaults.has(k)).sort(),
    required: [...d.required].sort(),
    prefill: { ...d.prefill },
    shown: [...d.defaults].filter((k) => !d.hidden.has(k)).sort(),
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  return JSON.stringify(layoutOf(a)) === JSON.stringify(layoutOf(b));
}

let keySeq = 0;
const newKey = () => `forms-${Date.now().toString(36)}-${(keySeq += 1)}`;

export function Forms() {
  const workspaceId = useWorkspaceId();
  if (workspaceId === null) return <NoWorkspaceState />;
  return <FormsPage workspaceId={workspaceId} />;
}

export function FormsPage({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const canRead = useCan(CAP.readMasterData);
  const canWrite = useCan(CAP.manageSettings);
  const [kinds, setKinds] = useState<{ entityKind: string; label: Text }[] | null>(null);
  const [kind, setKind] = useState<string>('item');
  const [form, setForm] = useState<ResolvedFormDto | null>(null);
  const [loadError, setLoadError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    const listed = await client.call('forms_list', { workspaceId });
    if (isErr(listed.body)) {
      setLoadError(listed.body);
      return;
    }
    setKinds((listed.body as unknown as { forms: { entityKind: string; label: Text }[] }).forms);
    const got = await client.call('forms_get', { workspaceId, entityKind: kind });
    if (isErr(got.body)) {
      setLoadError(got.body);
      return;
    }
    setLoadError(null);
    setForm((got.body as unknown as { form: ResolvedFormDto }).form);
  }, [client, workspaceId, kind]);

  useEffect(() => {
    if (canRead) void load();
  }, [load, canRead]);

  const header = (
    <SurfaceHeader
      title={t('forms.title')}
      titleId="forms-title"
      help={<SurfaceHelp surface="Forms" />}
      actions={
        kinds !== null && kinds.length > 1 ? (
          <Select
            value={kind}
            onChange={(v) => setKind(v)}
            options={kinds.map((k) => ({ value: k.entityKind, label: locale === 'en' ? k.label.en : k.label['de-CH'] }))}
            ariaLabel={t('forms.kind')}
          />
        ) : null
      }
    />
  );

  let body;
  if (!canRead) body = <PermissionDenied body={t('forms.denied')} />;
  else if (form === null && loadError !== null) body = <ErrorBanner context="read" error={loadError} onRetry={() => void load()} />;
  else if (form === null) body = <Skeleton rows={6} labelKey="forms.loading" />;
  else body = <FormEditor key={form.entityKind} workspaceId={workspaceId} form={form} canWrite={canWrite} onSaved={() => void load()} />;

  return (
    <section className="forms" aria-labelledby="forms-title">
      {header}
      {body}
    </section>
  );
}

export function FormEditor({
  workspaceId,
  form,
  canWrite,
  onSaved,
}: {
  workspaceId: string;
  form: ResolvedFormDto;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const { t, locale } = useI18n();
  const client = useClient();
  const initial = useMemo(() => draftOf(form), [form]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [error, setError] = useState<Err | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<FormChangeDto[] | null>(null);
  useEffect(() => setDraft(initial), [initial]);

  const words = (x: Text) => (locale === 'en' ? x.en : x['de-CH']);
  const groupOf = (key: string) => form.groups.find((g) => g.key === key) as ResolvedGroupDto;
  const dirty = !sameDraft(draft, initial);

  const change = (fn: (d: Draft) => void) => {
    setSaved(false);
    setDraft((d) => {
      const next: Draft = { order: [...d.order], hidden: new Set(d.hidden), required: new Set(d.required), prefill: { ...d.prefill }, defaults: d.defaults };
      fn(next);
      return next;
    });
  };
  const move = (key: string, dir: -1 | 1) =>
    change((d) => {
      const i = d.order.indexOf(key);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= d.order.length) return;
      [d.order[i], d.order[j]] = [d.order[j] as string, d.order[i] as string];
    });

  async function save() {
    setSaving(true);
    setError(null);
    const { body } = await client.call('forms_set', { workspaceId, entityKind: form.entityKind, layout: layoutOf(draft), idempotencyKey: newKey() });
    setSaving(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    setSaved(true);
    onSaved();
  }

  async function reset() {
    setError(null);
    const { body } = await client.call('forms_reset', { workspaceId, entityKind: form.entityKind, idempotencyKey: newKey() });
    if (isErr(body)) {
      setError(body);
      return;
    }
    setSaved(true);
    onSaved();
  }

  async function openHistory() {
    const { body } = await client.call('forms_history', { workspaceId, entityKind: form.entityKind });
    if (isErr(body)) {
      setError(body);
      return;
    }
    setHistory((body as unknown as { changes: FormChangeDto[] }).changes);
  }

  const onRowKey = (key: string) => (event: KeyboardEvent<HTMLLIElement>) => {
    if (!canWrite || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    move(key, event.key === 'ArrowUp' ? -1 : 1);
  };

  return (
    <div className="forms-editor" data-kind={form.entityKind}>
      <div className="forms-editor__head">
        <h2 className="forms-editor__title">{words(form.label)}</h2>
        <div className="forms-editor__tools">
          <IconButton icon="history" context={t('forms.historyContext')} onClick={() => void openHistory()} />
          {canWrite && form.workspace !== null && <IconButton icon="reset" context={t('forms.resetContext')} onClick={() => void reset()} />}
        </div>
      </div>
      {error !== null && (
        <p className="status-line status-error" role="alert">
          {refusalText(t, error, { own: 'forms.refusal' })}
        </p>
      )}
      {saved && !dirty && <ActionFeedback tone="success" message={t('forms.saved')} />}
      <ol className="forms-groups" aria-label={t('forms.groups')}>
        {draft.order.map((key, index) => {
          const group = groupOf(key);
          const hidden = draft.hidden.has(key);
          const holdsRequired = group.fields.some((f) => draft.required.has(f.key));
          const hideBlocked = group.locked ? t('forms.lockedContext') : holdsRequired ? t('forms.requiredInsideContext') : null;
          return (
            <li key={key} className={`forms-group${hidden ? ' forms-group--hidden' : ''}`} data-group={key} onKeyDown={onRowKey(key)}>
              <div className="forms-group__head">
                <span className="forms-group__name">{words(group.label)}</span>
                <span className="forms-group__tools">
                  {hidden ? (
                    <IconButton icon="show" small context={words(group.label)} disabled={!canWrite} onClick={() => change((d) => d.hidden.delete(key))} />
                  ) : (
                    <IconButton
                      icon="hide"
                      small
                      context={hideBlocked ?? words(group.label)}
                      disabled={!canWrite || hideBlocked !== null}
                      onClick={() => change((d) => d.hidden.add(key))}
                    />
                  )}
                  {canWrite && (
                    <OverflowMenu
                      label={t('forms.more', { group: words(group.label) })}
                      items={[
                        { key: 'up', label: t('forms.moveUp'), disabled: index === 0, onSelect: () => move(key, -1) },
                        { key: 'down', label: t('forms.moveDown'), disabled: index === draft.order.length - 1, onSelect: () => move(key, 1) },
                      ]}
                    />
                  )}
                </span>
              </div>
              {!hidden && (
                <ul className="forms-fields">
                  {group.fields.map((f) => (
                    <li key={f.key} className="forms-field" data-field={f.key}>
                      <span className="forms-field__name">{words(f.label)}</span>
                      <label className="forms-field__required">
                        <input
                          type="checkbox"
                          checked={f.alwaysRequired || draft.required.has(f.key)}
                          disabled={!canWrite || !f.requirable}
                          onChange={(event) =>
                            change((d) => {
                              if (event.target.checked) d.required.add(f.key);
                              else d.required.delete(f.key);
                            })
                          }
                        />
                        <span>{t('forms.required')}</span>
                      </label>
                      {f.prefillValues !== null && (
                        <span className="forms-field__prefill">
                          <Select
                            value={draft.prefill[f.key] ?? ''}
                            disabled={!canWrite}
                            onChange={(v) =>
                              change((d) => {
                                if (v === '') delete d.prefill[f.key];
                                else d.prefill[f.key] = v;
                              })
                            }
                            options={[
                              { value: '', label: t('forms.noPrefill') },
                              ...f.prefillValues.map((v) => ({ value: v, label: prefillLabel(t, form.entityKind, f.key, v) })),
                            ]}
                            ariaLabel={t('forms.prefillFor', { field: words(f.label) })}
                          />
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
      {canWrite && (
        <div className="forms-editor__foot">
          <button type="button" className="btn btn--primary" disabled={!dirty || saving} onClick={() => void save()}>
            {t('forms.save')}
          </button>
        </div>
      )}
      {history !== null && (
        <DetailDrawer open onClose={() => setHistory(null)} title={t('forms.historyTitle', { form: words(form.label) })} closeLabel={t('forms.close')}>
          {history.length === 0 ? (
            <p className="forms-history__empty">{t('forms.historyEmpty')}</p>
          ) : (
            <ul className="forms-history">
              {history.map((h) => (
                <li key={h.id}>
                  {t(h.kind === 'reset' ? 'forms.historyReset' : 'forms.historySet', { who: h.actor, date: formatDate(h.at) })}
                </li>
              ))}
            </ul>
          )}
        </DetailDrawer>
      )}
    </div>
  );
}

/** A prefill value in words: the record kind's own i18n key where it has one (`item.kind.service`). */
export function prefillLabel(t: (key: string) => string, entityKind: string, field: string, value: string): string {
  const key = `${entityKind}.${field}.${value}`;
  const said = t(key);
  return said === key ? value : said;
}

export default Forms;
