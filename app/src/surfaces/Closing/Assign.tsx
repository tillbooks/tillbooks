/**
 * Who does an open step and by when (G22 §11.5). Both fields store themselves: a person when they are picked, a date
 * when it is read. The way back stands beside the words in the card's head. Without the right both are text behind the
 * padlock; a settled step names who settled it instead, and a locked period is not planned any more.
 */
import { useEffect, useMemo, useState } from 'react';

import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { formatDate, useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { displayName, type SeatMember } from '../../lib/displayName';
import type { StepProps } from './acts';
import { rec, type AssignmentView } from './model';
import { useWriteKeys } from './writeKeys';

export interface MemberView {
  userId: string;
  name: string;
  /** Can still act: only then somebody is offered. */
  active: boolean;
}

/** The book's people and agents, a seat without a name by the seat's own words. A refused read leaves the list empty, never invented. */
export function useMembers(workspaceId: string): readonly MemberView[] {
  const t = useT();
  const client = useClient();
  const [members, setMembers] = useState<readonly (SeatMember & { active: boolean })[]>([]);
  useEffect(() => {
    let live = true;
    void client.call('list_members', { workspaceId }).then(({ body }) => {
      const rows = isErr(body) ? null : (body as { members?: unknown }).members;
      if (!live || !Array.isArray(rows)) return;
      setMembers(
        rows.flatMap((raw) => {
          const m = rec(raw);
          if (m === null || typeof m.userId !== 'string') return [];
          const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
          return [{ userId: m.userId, actorId: text(m.actorId), displayName: text(m.displayName), email: text(m.email), active: (m.status === 'active' || m.status === 'pending') && (m.suspendedAt ?? null) === null }];
        }),
      );
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return useMemo(() => members.flatMap((m) => (m.userId === null ? [] : [{ userId: m.userId, name: displayName(m.userId, members, t).label, active: m.active }])), [members, t]);
}

/** The person of a step, by name: the engine's, or the seat's own words where it has none. */
export function plannedName(t: ReturnType<typeof useT>, members: readonly MemberView[], a: AssignmentView | null): string {
  if (a === null || a.userId === null) return '';
  return a.name ?? members.find((m) => m.userId === a.userId)?.name ?? displayName(a.userId, [], t).label;
}

type Change = { assigneeUserId?: string | null; dueAt?: string | null };

export function Assign({ workspaceId, view, step, acts, members }: StepProps & { members: readonly MemberView[] }) {
  const t = useT();
  const client = useClient();
  const canManage = useCan(CAP.manageChecklists);
  const keys = useWriteKeys();
  const [refused, setRefused] = useState<string | null>(null);
  /** An emptied date that had no own day behind it: the field shows the period's day again. */
  const [drawn, setDrawn] = useState(0);
  if ((view.lock !== null && !view.lock.takesClosingEntries) || step.state === 'done' || step.state === 'not_needed') return null;

  const now: AssignmentView = step.assignment ?? { userId: null, name: null, carried: false, dueAt: null };
  const due = step.dueAt ?? now.dueAt;
  // The law's day for the return stands; a person's own day can only come before it.
  const latest = step.stepId === 'vat' && typeof step.detail.dueAt === 'string' ? step.detail.dueAt : null;

  const send = async (change: Change): Promise<boolean> => {
    const input = { period: view.period, stepId: step.stepId, ...change };
    const { body } = await client.call('closing_assign', { workspaceId, ...input, idempotencyKey: keys.keyFor(input) });
    keys.settle(input, body);
    if (!isErr(body)) return true;
    setRefused(t(body.error === 'invalid_assignee' ? 'closing.assign.notAMember' : body.error === 'period_locked' ? 'closing.assign.locked' : 'closing.assign.failed'));
    return false;
  };
  const store = async (change: Change, words: string) => {
    setRefused(null);
    const through = await send(change);
    // The person who shows may come from an earlier month: taking the change back names them for this one, the same person.
    const before: Change = change.assigneeUserId !== undefined ? { assigneeUserId: now.userId } : { dueAt: now.dueAt };
    if (through)
      acts.changed(words, async () => {
        // The step is read again after this, so a refusal is said where the words stood.
        acts.changed((await send(before)) ? undefined : t('closing.assign.failed'));
      });
  };

  if (!canManage) {
    if (now.userId === null && now.dueAt === null) return null;
    return (
      <p className="clo-line clo-plan">
        <Tooltip content={t('checklists.needsManage')}>
          <span className="clo-an" tabIndex={0} role="img" aria-label={t('checklists.needsManage')}>
            <LockGlyph size={16} />
          </span>
        </Tooltip>
        <span>{[plannedName(t, members, now), due === null ? '' : t('closing.until', { date: formatDate(due) })].filter((x) => x !== '').join(', ')}</span>
      </p>
    );
  }

  const offered = members.filter((m) => m.active);
  const known = now.userId === null || offered.some((m) => m.userId === now.userId) ? offered : [{ userId: now.userId, name: plannedName(t, members, now), active: false }, ...offered];
  return (
    <div className="clo-plan">
      <span className="clo-dim">{t('closing.col.who')}</span>
      <Select
        className="clo-plan__who"
        ariaLabel={t('closing.col.who')}
        value={now.userId ?? ''}
        options={[{ value: '', label: t('closing.assign.nobody') }, ...known.map((m) => ({ value: m.userId, label: m.name }))]}
        onChange={(v) => {
          if (v === (now.userId ?? '')) return;
          const name = known.find((m) => m.userId === v)?.name;
          void store({ assigneeUserId: v === '' ? null : v }, name === undefined ? t('closing.assign.cleared') : t('closing.assign.named', { name }));
        }}
      />
      <span className="clo-dim clo-plan__by">{t('closing.col.due')}</span>
      <DateField
        className="clo-plan__due"
        key={drawn}
        ariaLabel={t('closing.col.due')}
        max={latest}
        value={due}
        onChange={(v) => {
          if (v === due) return;
          if (v === null && now.dueAt === null) return setDrawn((n) => n + 1);
          if (v !== null && latest !== null && v > latest) {
            setDrawn((n) => n + 1);
            return setRefused(t('closing.assign.vatDue', { date: formatDate(latest) }));
          }
          void store({ dueAt: v }, v === null ? t('closing.assign.dateCleared') : t('closing.until', { date: formatDate(v) }));
        }}
      />
      {refused !== null && (
        <p role="alert" className="clo-refused">
          {refused}
        </p>
      )}
    </div>
  );
}
