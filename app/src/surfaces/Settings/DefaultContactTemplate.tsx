/**
 * C00 US-C00.40: which template every new customer takes (`contacts.default_template`), by name, never by id. Making and
 * changing the templates is an agent's work until the owner has picked the page for it (24.12.2026).
 */
import { useEffect, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { Select } from '../../components/Select';
import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';

export const DEFAULT_CONTACT_TEMPLATE_SETTING = 'contacts.default_template';

interface Template {
  id: string;
  name: string;
}

/** The templates in the order they were made; null until they are read, and when they cannot be. */
function useTemplates(needed: boolean): readonly Template[] | null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [read, setRead] = useState<{ workspaceId: string; templates: readonly Template[] } | null>(null);
  useEffect(() => {
    if (!needed || workspaceId === null) return undefined;
    let live = true;
    void client.call('contact_templates', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setRead({ workspaceId, templates: (body as { templates?: Template[] }).templates ?? [] });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, needed]);
  return read !== null && read.workspaceId === workspaceId ? read.templates : null;
}

export function DefaultContactTemplate({ value, label, disabled, onChange }: { value: string; label: string; disabled: boolean; onChange: (next: string) => void }) {
  const t = useT();
  const templates = useTemplates(true);
  const listed = (templates ?? []).map((x) => ({ value: x.id, label: x.name }));
  // One that is set and not in the list is never shown as «Keine»: until the read is there it has no name yet.
  const missing = value !== '' && !listed.some((o) => o.value === value);
  return (
    <Select
      className="settings-select"
      value={value}
      options={[{ value: '', label: t('settingsHub.contactTemplates.none') }, ...listed, ...(missing ? [{ value, label: templates === null ? '…' : t('settingsHub.contactTemplates.gone') }] : [])]}
      onChange={onChange}
      ariaLabel={label}
      disabled={disabled || templates === null}
      fitLongest
    />
  );
}

/** A stored value of the setting in words, for its history. */
export function ContactTemplateName({ id }: { id: string }) {
  const t = useT();
  const templates = useTemplates(id !== '');
  if (id === '') return <>{t('settingsHub.contactTemplates.none')}</>;
  return <>{templates === null ? '' : (templates.find((x) => x.id === id)?.name ?? t('settingsHub.contactTemplates.gone'))}</>;
}
