/**
 * C00 US-C00.40, «Vorlagen für Kunden» (`/contact-templates`, a page of Einstellungen › Verkauf): the templates a new
 * customer's form offers, and which one every new customer takes (owner's pick of 24.12.2026, «Field in the form»).
 *
 * A row opens in place with its name and the five values. Every change is stored at once, and the page says nothing about
 * it: a note with «Rückgängig» belongs to the lines and words of an invoice (the picked page, 24.12.2026). A template is
 * not deleted here: the page he picked draws no such act.
 * The engine is the gate: a save goes out under `manage_master_data`, the standard is a setting owned by `issue`.
 */
import { usePhone } from '../OpenItems/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { DataTable } from '../../components/DataTable';
import { Field } from '../../components/Field';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { useUndoToast } from '../../components/UndoToast';
import { useT } from '../../i18n';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { paymentTermsRuleOf, termsWords } from '../../lib/paymentTerms';
import { PresetFields, type Preset, type Presets } from '../Contacts/PresetFields';
import { allSegments, type Contact, type ContactKind } from '../Contacts/model';
import { DEFAULT_CONTACT_TEMPLATE_SETTING } from '../Settings/DefaultContactTemplate';
import './ContactTemplates.css';

/** What a template holds. The form shows five of them; the rest goes back as it came. */
interface Values extends Record<string, unknown> {
  kind?: ContactKind;
  defaultCurrency?: string;
  paymentTermsDays?: number;
  paymentTermsRule?: string;
  lang?: string;
  segments?: string[];
}
interface Template {
  id: string;
  name: string;
  isDefault: boolean;
  values: Values;
}

const keyOf = (r: Template): string => r.id;

function presetsOf(v: Values): Presets {
  return {
    kind: v.kind ?? 'company',
    currency: v.defaultCurrency ?? '',
    days: v.paymentTermsDays === undefined ? '' : String(v.paymentTermsDays),
    rule: paymentTermsRuleOf(v.paymentTermsRule),
    lang: v.lang ?? '',
    segments: v.segments ?? [],
  };
}


/** The whole set of values after one field changed; an empty one is left out of the template. */
function changed(v: Values, field: Preset, to: Partial<Presets>): Values {
  const next = { ...presetsOf(v), ...to };
  const days = next.days.trim();
  switch (field) {
    case 'kind':
      return { ...v, kind: next.kind };
    case 'currency':
      return { ...v, defaultCurrency: next.currency === '' ? undefined : next.currency };
    case 'terms':
      // What is no number goes out as typed: the engine refuses it by name.
      return { ...v, paymentTermsDays: days === '' ? undefined : /^\d+$/.test(days) ? Number(days) : (days as unknown as number), paymentTermsRule: days === '' || next.rule === 'days' ? undefined : next.rule };
    case 'lang':
      return { ...v, lang: next.lang === '' ? undefined : next.lang };
    case 'segment':
      return { ...v, segments: next.segments.length === 0 ? undefined : [...next.segments] };
  }
}

export function ContactTemplates() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);
  const canSetDefault = can(CAP.issue);
  const { refuse, toast } = useUndoToast();

  const [templates, setTemplates] = useState<readonly Template[]>([]);
  const [segments, setSegments] = useState<readonly string[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<'denied' | 'error' | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const { body, status } = await client.call('contact_templates', { workspaceId });
    setLoading(false);
    if (isErr(body)) return setFailed(body.error === 'permission_denied' || status === 403 ? 'denied' : 'error');
    setFailed(null);
    setTemplates((body as { templates?: Template[] }).templates ?? []);
  }, [client, workspaceId]);
  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('list_contacts', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setSegments(allSegments((body as { contacts?: Contact[] }).contacts ?? []));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  /** One write after the other: each change is made on the values as the books hold them then, not as the list showed them. */
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<T,>(what: () => Promise<T>): Promise<T> => {
    const mine = turn.current.then(what);
    turn.current = mine.catch(() => undefined);
    return mine;
  }, []);

  /** One write, then the list as the books have it; false when it was refused, and why is said. */
  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      const { body } = await client.call(action, { workspaceId, ...input, idempotencyKey: crypto.randomUUID() });
      if (isErr(body)) refuse(refusalText(t, body as Err, { keys: { invalid_payment_terms_days: 'contact.error.paymentTerms' } }));
      await load();
      return isErr(body) ? null : (body as Record<string, unknown>);
    },
    [client, workspaceId, load, refuse, t],
  );

  const rename = async (was: Template, name: string) => {
    await inTurn(() => write('contact_template_save', { templateId: was.id, name }));
  };
  /** One change on the values the books hold now; answers the name and the values it found. */
  const put = (id: string, change: (now: Values) => Values) =>
    inTurn(async (): Promise<Pick<Template, 'name' | 'values'> | null> => {
      const { body } = await client.call('contact_templates', { workspaceId });
      if (isErr(body)) refuse(refusalText(t, body as Err));
      const now = isErr(body) ? undefined : ((body as { templates?: Template[] }).templates ?? []).find((x) => x.id === id);
      if (now === undefined) {
        // Deleted elsewhere: said, and the list shows it.
        if (!isErr(body)) refuse(refusalText(t, { ok: false, error: 'not_found' }));
        await load();
        return null;
      }
      return (await write('contact_template_save', { templateId: id, values: change(now.values) })) === null ? null : { name: now.name, values: now.values };
    });
  /** One field, on the values the books hold now. */
  const setField = async (id: string, field: Preset, to: Partial<Presets>) => {
    await put(id, (now) => changed(now, field, to));
  };
  const add = async () => {
    const taken = new Set(templates.map((x) => x.name.trim().toLowerCase()));
    const base = t('contactTemplates.new');
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
    // A new template starts as the picked page draws it: a company, CHF, 30 days, German.
    const made = await write('contact_template_save', { name, values: { kind: 'company', defaultCurrency: 'CHF', paymentTermsDays: 30, lang: 'de-CH' } });
    const id = (made?.template as { id?: string } | undefined)?.id;
    if (id !== undefined) setOpen(id);
  };
  const setDefault = useCallback(
    async (id: string) => {
      const key = DEFAULT_CONTACT_TEMPLATE_SETTING;
      // No standard is the setting taken away: the engine takes no empty value.
      await (id === '' ? write('settings_reset', { key }) : write('settings_set', { key, value: id }));
    },
    [write],
  );

  // On a phone the list keeps the template, its Zahlungsfrist and the standard (the picked page); the rest stands in the open row.
  const phone = usePhone();
  const columns = useMemo<TableColumn<Template>[]>(
    () => [
      { key: 'name', header: t('contact.template'), name: true, ...(phone ? { fill: true } : {}) },
      { key: 'currency', header: t('contactTemplates.currency'), kind: 'category', hidden: phone, value: (r) => r.values.defaultCurrency ?? null },
      { key: 'terms', header: t('contact.paymentTerms'), kind: 'text', value: (r) => (r.values.paymentTermsDays === undefined ? null : termsWords(t, r.values.paymentTermsDays, paymentTermsRuleOf(r.values.paymentTermsRule))) },
      { key: 'lang', header: t('contact.lang'), kind: 'category', hidden: phone, value: (r) => (r.values.lang === undefined ? null : t(`contact.langs.${r.values.lang}`)) },
      { key: 'segment', header: t('contact.segment'), kind: 'text', hidden: phone, value: (r) => r.values.segments?.join(', ') ?? null },
      {
        key: 'default',
        header: t('contactTemplates.default'),
        kind: 'category',
        control: true,
        value: (r) => (r.isDefault ? t('contactTemplates.default') : null),
        render: (r) => <label className="check-cell"><input type="checkbox" checked={r.isDefault} disabled={!canSetDefault} aria-label={t('contactTemplates.isDefault', { name: r.name })} onChange={() => void setDefault(r.isDefault ? '' : r.id)} /></label>,
      },
    ],
    [t, canSetDefault, setDefault, phone],
  );
  // The engine lists them in the order they were made, so a new one stands at the end (the picked page).
  const list = useTableList<Template>({ id: 'contact-templates', columns, rows: templates, rowKey: keyOf, loads: 'all' });

  if (workspaceId === null) return <NoWorkspaceState body={t('contactTemplates.noWorkspace')} />;
  if (failed === 'denied') return <PermissionDenied title={t('nav.contactTemplates')} />;

  return (
    <div className="contact-templates">
      <SurfaceHeader
        title={t('nav.contactTemplates')}
        {...list.count}
        actions={
          <>
            {canWrite && (
              <button type="button" className="btn btn--primary" disabled={loading || failed !== null} onClick={() => void add()}>
                {t('contactTemplates.new')}
              </button>
            )}
            <TableGear />
          </>
        }
      />
      {failed === 'error' && <ErrorBanner context="read" message={t('contactTemplates.unread')} onRetry={() => void load()} />}
      <DataTable
        list={list}
        caption={t('nav.contactTemplates')}
        loading={loading}
        skeletonRows={3}
        expand={{
          label: (r) => r.name,
          openKey: open,
          onOpenChange: setOpen,
          render: (r) => (
            <div className="contact-template-open form-line">
              <TemplateName key={r.name} name={r.name} disabled={!canWrite} onStore={(name) => void rename(r, name)} />
              <PresetFields values={presetsOf(r.values)} segments={segments} disabled={!canWrite} mayBeEmpty onChange={(field, to) => void setField(r.id, field, to)} />
            </div>
          ),
        }}
        emptyState={<EmptyState title={t('contactTemplates.empty')} />}
      />
      {toast}
    </div>
  );
}

/** Stored on leaving the field; an empty one goes back to what it was. */
function TemplateName({ name, disabled, onStore }: { name: string; disabled: boolean; onStore: (name: string) => void }) {
  const t = useT();
  const [text, setText] = useState(name);
  const store = () => {
    const next = text.trim();
    if (next === '') setText(name);
    else if (next !== name) onStore(next);
  };
  return (
    <Field size="short" label={t('contact.name')}>
      <input className="field" value={text} maxLength={80} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={store} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
    </Field>
  );
}

export default ContactTemplates;
