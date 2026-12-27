/**
 * A24 US-A24.32: the bar over every page while this tab looks at the company as a role sees it (`lib/role-view.ts`).
 *
 * It stands outside the scrolling page, so it stays in view: the way out, the role with the way to another one, and that
 * nothing can be changed. The list of roles is the person's own read, never the role's.
 */
import { useEffect, useState } from 'react';

import './RoleViewBar.css';
import { useT } from '../i18n';
import { Select } from '../components/Select';
import { EyeGlyph } from '../components/icons';
import { IconButton } from '../components/IconButton';
import { isErr } from '../lib/client';
import { useClient } from '../lib/client-context';
import { currentRoleView, endRoleView, startRoleView } from '../lib/role-view';
import { useWorkspaceId } from './workspace';

const SHIPPED = ['owner', 'viewer', 'bookkeeper', 'treuhaender', 'agent'];

interface RoleName {
  id: string;
  name: string;
}

/** Is this tab looking at the company as a role? Another company in the same tab is not in the view. */
export function useRoleViewOpen(): boolean {
  const workspaceId = useWorkspaceId();
  return currentRoleView() !== null && currentRoleView()?.workspaceId === workspaceId;
}

export function RoleViewBar() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const view = currentRoleView();
  const open = view !== null && view.workspaceId === workspaceId;
  const roleId = open ? view.roleId : null;
  const [roles, setRoles] = useState<RoleName[]>([]);

  useEffect(() => {
    if (workspaceId === null || roleId === null) return undefined;
    let live = true;
    void client.callAsMyself('list_roles', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const list = (body as unknown as { roles?: RoleName[] }).roles ?? [];
      // Archived meanwhile: there is nothing left to look at.
      if (list.length > 0 && !list.some((r) => r.id === roleId)) endRoleView();
      else setRoles(list);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, roleId]);

  // A role is one company's: choosing another one in this tab is the way out of the view.
  const elsewhere = view !== null && workspaceId !== null && !open;
  useEffect(() => {
    if (elsewhere) endRoleView('/');
  }, [elsewhere]);

  if (!open || workspaceId === null || roleId === null) return null;
  const nameOf = (r: RoleName): string => (SHIPPED.includes(r.id) ? t(`identity.role.${r.id}`) : r.name);
  return (
    <section className="role-view-bar" aria-label={t('roleView.label')}>
      <IconButton quiet={false} icon="close" name={t('roleView.leave')} context={t('roleView.label')} className="role-view-bar__back" onClick={() => endRoleView()} />
      <span className="role-view-bar__title">{t('roleView.title')}</span>
      <Select
        className="role-view-bar__role"
        value={roleId}
        ariaLabel={t('roleView.role')}
        placeholder=""
        options={roles.map((r) => ({ value: r.id, label: nameOf(r) }))}
        onChange={(next) => {
          if (next !== roleId) startRoleView(workspaceId, next);
        }}
      />
      <span className="role-view-bar__only">
        <EyeGlyph size={16} aria-hidden="true" />
        <span className="role-view-bar__word">{t('roleView.readOnly')}</span>
      </span>
    </section>
  );
}
