/**
 * A person's row, open below itself (DESIGN.md D288 line 7): the way to their role, their acts, their last day, and what
 * they may do, in the same one word per area a role has (the owner's pick of 23.12.2026).
 *
 * The words are the role's, from `list_roles`; whether the person holds them now is the engine's answer
 * (`explain_member_access`), read when the row opens and never for the whole roster. Pausing and the last day are
 * absolute and audited by the engine; nothing asks for a typed reason (D287): the optional reason stays the MCP verb's.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr } from '../../lib/client';
import { usePhone } from '../Journal/usePhone';
import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { ChevronRightGlyph, StatusWarnGlyph } from '../../components/icons';
import { AreaWords } from './AreaWords';
import type { AreaEntry, RoleDto } from './roleModel';

export interface DetailMember {
  memberId: string;
  role: string;
  status: 'pending' | 'active' | 'suspended' | 'expired';
  expiresOn?: string | null;
  suspendedAt?: string | null;
  conflicts?: readonly string[];
}

interface Explained {
  holds: boolean;
  conflicts?: readonly string[];
}

/** «31.03.2027» from an ISO day, the Swiss date the rest of the Studio shows. */
export function swissDay(iso: string): string {
  const [y, m, d] = iso.split('-');
  return y !== undefined && m !== undefined && d !== undefined ? `${d}.${m}.${y}` : iso;
}

export function MemberDetail({
  member,
  name,
  role,
  roleName,
  table,
  canManage,
  busy,
  facts,
  onSuspend,
  onSetExpiry,
  onRevoke,
  onOpenRole,
  onViewAs,
  pairLabel,
}: {
  member: DetailMember;
  name: string;
  role: RoleDto | undefined;
  roleName: string;
  table: readonly AreaEntry[];
  canManage: boolean;
  busy: boolean;
  /** What the row has no room for at this width, or the person took out of it: a label and its value each. */
  facts: readonly { key: string; label: string; value: ReactNode }[];
  onSuspend: (suspended: boolean) => void;
  onSetExpiry: (expiresOn: string | null) => void;
  onRevoke: () => void;
  /** Absent without the Rollen tab: the role is then plain words. */
  onOpenRole: ((roleId: string) => void) | undefined;
  /** US-A24.32: look at the company as this role sees it. Absent while `access.preview_as_role` is off. */
  onViewAs?: ((roleId: string) => void) | undefined;
  pairLabel: (pair: string) => string;
}) {
  const t = useT();
  const phone = usePhone();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [explained, setExplained] = useState<Explained | null>(null);

  useEffect(() => {
    let live = true;
    if (workspaceId === null) return undefined;
    void client.call('explain_member_access', { workspaceId, memberId: member.memberId }).then((r) => {
      if (live && !isErr(r.body)) setExplained(r.body as unknown as Explained);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, member.memberId, member.role, member.status]);

  const conflicts = explained?.conflicts ?? member.conflicts ?? [];
  const paused = member.status === 'suspended';
  const until = member.expiresOn ?? null;

  return (
    <div className="role-open">
      <div className="role-open__tools">
        {onOpenRole === undefined ? (
          <span>{t('members.detail.role', { role: roleName })}</span>
        ) : (
          <button type="button" className="members-rolelink role-open__people" onClick={() => onOpenRole(member.role)}>
            {/* A phone's facts name the role in its field: the way there does not say it a second time. */}
            {phone ? t('members.detail.openRole') : t('members.detail.role', { role: roleName })}
            <ChevronRightGlyph size={14} aria-hidden="true" />
          </button>
        )}
        {explained !== null && !explained.holds && member.status !== 'active' && <span className="members-dim">{t(`members.detail.holdsNothing.${member.status}`)}</span>}
        <span className="role-open__acts">
        {onViewAs !== undefined && <IconButton icon="show" small name={t('members.roles.viewAs')} context={roleName} onClick={() => onViewAs(member.role)} />}
        {canManage && member.status !== 'pending' && (
          <IconButton
            icon={paused ? 'resume' : 'pause'}
            small
            name={t(paused ? 'members.detail.resume' : 'members.detail.pause')}
            context={name}
            disabled={busy}
            onClick={() => onSuspend(!paused)}
          />
        )}
        {canManage && (
          <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={onRevoke}>
            {t('members.revoke')}
          </button>
        )}
        </span>
      </div>
      {conflicts.map((pair) => (
        <div key={pair} className="role-open__conflict">
          <StatusWarnGlyph size={16} />
          <span>{t('members.roles.conflictIn', { pair: pairLabel(pair) })}</span>
        </div>
      ))}
      <div className="members-detail">
        <dl className="members-facts">
          {(canManage || until !== null) && (
            <div className="members-facts__row">
              <dt>{t('members.detail.validUntil')}</dt>
              <dd>
                {canManage ? (
                  <DateField
                    value={until}
                    ariaLabel={t('members.detail.validUntil')}
                    placeholder={t('members.detail.unlimited')}
                    disabled={busy}
                    className="members-date"
                    // Enter stores; the field then rests, and leaving a resting field is not a second act.
                    onChange={(iso) => (busy ? undefined : onSetExpiry(iso))}
                  />
                ) : (
                  swissDay(until as string)
                )}
              </dd>
            </div>
          )}
          {facts.map((f) => (
            <div key={f.key} className="members-facts__row">
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
        <AreaWords areas={role?.areas ?? []} blocked={role?.blockedByArea} table={table} label={t('members.detail.may', { name })} />
      </div>
    </div>
  );
}
