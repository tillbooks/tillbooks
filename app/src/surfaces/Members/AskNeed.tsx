/**
 * The answer to a need (US-A24.89): what this person may today, and the ways there, the smallest first. Every line says
 * what it changes, what follows and for how many people; «Anwenden» is one act with one way back.
 *
 * THE ENGINE PLANS (`plan_access_need`), THE PAGE SAYS IT IN WORDS. A way the engine would refuse says why instead of
 * offering a button.
 */
import { useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr, type Err } from '../../lib/client';
import { useI18n, useT, useTStrict } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { ErrorBanner } from '../../components/states/ErrorBanner';
import { ChevronRightGlyph, StatusWarnGlyph } from '../../components/icons';
import { sideWords } from '../Settings/SodPairs';
import { usePhone } from '../Journal/usePhone';
import { sentence, type Ask, type AskWords } from './askModel';
import type { AreaStep, RoleArea } from './roleModel';

export interface NeedProposal {
  kind: 'role' | 'change' | 'new_role';
  roleId: string;
  give: readonly string[];
  take: readonly string[];
  areas: readonly { area: RoleArea; from: AreaStep | 'teilweise' | 'kein'; to: AreaStep | 'teilweise' | 'kein' }[];
  people: number;
  conflicts?: readonly string[];
  refused?: string;
  action: 'set_role' | 'set_role_area' | 'copy_role';
  input: Readonly<Record<string, unknown>>;
}

interface Plan {
  roleId: string;
  today: readonly { capability: string; holds: boolean }[];
  met: boolean;
  proposals: NeedProposal[];
}

type Need = Extract<Ask, { kind: 'need' }>;

/** Above this many rights a line names the first ones and counts the rest, one press away. */
const NAMES = 3;

const REFUSALS = ['last_owner', 'self_bound', 'owner_only', 'grant_exceeds_own_rights', 'sod_conflict', 'person_only', 'builtin_fixed'];

function Rights({ label, rights }: { label: string; rights: readonly string[] }) {
  const t = useT();
  const { locale } = useI18n();
  const [all, setAll] = useState(false);
  if (rights.length === 0) return null;
  const names = rights.map((r) => sideWords(locale, r));
  const cut = !all && names.length > NAMES + 1;
  return (
    <span className="members-need__rights">
      <span className="members-dim">{label}</span> {(cut ? names.slice(0, NAMES) : names).join(', ')}
      {cut && (
        <>
          {', '}
          <button type="button" className="members-need__more" onClick={() => setAll(true)}>
            {t('members.ask.more', { count: names.length - NAMES })}
          </button>
        </>
      )}
    </span>
  );
}

export function AskNeed({
  ask,
  words,
  stamp,
  busy,
  roleName,
  newRoleName,
  onOpenRole,
  onApply,
  pairLabel,
  conflictsToday,
}: {
  ask: Need;
  words: AskWords;
  /** Changes when the lists were read again: the plan is asked again too. */
  stamp: unknown;
  busy: boolean;
  roleName: (roleId: string) => string;
  /** The name a copy of this role would get. */
  newRoleName: (roleId: string) => string;
  onOpenRole: (roleId: string) => void;
  onApply: (proposal: NeedProposal, name: string) => Promise<void>;
  pairLabel: (pair: string) => string;
  /** The conflicts this person's role has today. */
  conflictsToday: readonly string[];
}) {
  const t = useT();
  const tStrict = useTStrict();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const narrow = usePhone();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<Err | null>(null);
  /** Asked again once a way was taken or refused. */
  const [again, setAgain] = useState(0);
  const head = useRef<HTMLHeadingElement | null>(null);
  const may = ask.may.map((i) => i.id);
  const mayNot = ask.mayNot.map((i) => i.id);
  const key = JSON.stringify([ask.person.memberId, may, mayNot]);

  useEffect(() => setPlan(null), [key]);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    const [memberId, give, take] = JSON.parse(key) as [string, string[], string[]];
    void client.call('plan_access_need', { workspaceId, memberId, may: give, mayNot: take }).then((r) => {
      if (!live) return;
      setError(isErr(r.body) ? r.body : null);
      setPlan(isErr(r.body) ? null : (r.body as unknown as Plan));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, key, stamp, again]);

  /** One press is one act: the ways are gone while it runs, and are planned anew from what is true then. */
  async function run(p: NeedProposal) {
    setPlan(null);
    await onApply(p, newRoleName(p.roleId));
    setAgain((n) => n + 1);
    head.current?.focus({ preventScroll: true });
  }

  const title = sentence(ask.person, ask.may, ask.mayNot, words);
  const people = (count: number) => t(count === 1 ? 'members.roles.personOne' : 'members.roles.personMany', { count });

  const change = (p: NeedProposal): string => {
    if (p.kind === 'role') return t('members.ask.change.role', { role: roleName(p.roleId) });
    if (p.kind === 'new_role') return t('members.ask.change.new', { name: newRoleName(p.roleId), role: roleName(p.roleId) });
    const areas = p.areas.map((a) => t('members.ask.change.area', { area: tStrict(`members.areaName.${a.area}`), from: tStrict(`members.word.${a.from}`), to: tStrict(`members.word.${a.to}`) }));
    return areas.length === 0 ? t('members.ask.change.rights', { role: roleName(p.roleId) }) : t('members.ask.change.areas', { role: roleName(p.roleId), areas: areas.join(', ') });
  };
  const effect = (p: NeedProposal) => (
    <span className="members-need__effect">
      <Rights label={t('members.ask.gives')} rights={p.give} />
      <Rights label={t('members.ask.takes')} rights={p.take} />
      {(p.conflicts ?? []).map((pair) => (
        <span key={pair} className="members-need__conflict">
          <StatusWarnGlyph size={16} />
          <span>
            {/* A conflict this person's role has today is not what the change brings. */}
            <span className="members-dim">{t(conflictsToday.includes(pair) ? 'members.ask.stays' : 'members.ask.gives')}</span>{' '}
            {t('members.roles.conflictIn', { pair: pairLabel(pair) })}
          </span>
        </span>
      ))}
    </span>
  );
  const apply = (p: NeedProposal) =>
    p.refused !== undefined ? (
      <span className="members-dim members-need__refused">{t(REFUSALS.includes(p.refused) ? `members.ask.refused.${p.refused}` : 'members.ask.refused.other')}</span>
    ) : (
      <button type="button" className="btn btn--secondary btn--sm" disabled={busy} aria-label={t('members.ask.applyThis', { change: change(p) })} onClick={() => void run(p)}>
        {t('members.ask.apply')}
      </button>
    );

  const columns: DataTableColumn<NeedProposal>[] = narrow
    ? [
        {
          key: 'change',
          header: t('members.ask.column.change'),
          fill: '16ch',
          render: (p) => (
            <span className="members-need__line">
              <span className="members-need__change">{change(p)}</span>
              {effect(p)}
              <span className="members-need__foot">
                <span className="members-dim">{people(p.people)}</span>
                {apply(p)}
              </span>
            </span>
          ),
        },
      ]
    : [
        { key: 'change', header: t('members.ask.column.change'), render: (p) => <span className="members-need__change">{change(p)}</span> },
        { key: 'effect', header: t('members.ask.column.effect'), fill: '24ch', render: effect },
        { key: 'people', header: t('members.ask.column.people'), align: 'end', render: (p) => <span className="members-need__people">{people(p.people)}</span> },
        { key: 'apply', header: t('members.ask.apply'), headerHidden: true, align: 'end', render: apply },
      ];

  if (error !== null && error.error === 'need_contradicts_itself')
    return (
      <section className="members-answer members-need" aria-label={title}>
        <div className="members-answer__head">
          <h2>{title}</h2>
        </div>
        <p className="members-need__met" role="status">
          {t('members.ask.contradicts', { right: sideWords(locale, String(error.capability ?? '')) })}
        </p>
      </section>
    );
  if (error !== null) return <ErrorBanner error={error} context="read" />;
  return (
    <section className="members-answer members-need" aria-label={title}>
      <div className="members-answer__head">
        <h2 ref={head} tabIndex={-1}>
          {title}
        </h2>
      </div>
      <div className="members-need__today">
        <span className="members-dim">{t('members.ask.today')}</span>
        {plan !== null && (
          <>
            <button type="button" className="members-rolelink" onClick={() => onOpenRole(plan.roleId)}>
              {t('members.ask.role', { role: roleName(plan.roleId) })}
              <ChevronRightGlyph size={14} aria-hidden="true" />
            </button>
            {plan.today.map((x) => (
              <span key={x.capability}>
                {sideWords(locale, x.capability)}: <strong>{t(x.holds ? 'members.ask.yes' : 'members.ask.no')}</strong>
              </span>
            ))}
          </>
        )}
      </div>
      {plan?.met === true ? (
        <p className="members-need__met" role="status">
          {t('members.ask.met')}
        </p>
      ) : (
        <DataTable
          columns={columns}
          rows={plan?.proposals ?? []}
          rowKey={(p) => p.kind}
          loading={plan === null}
          tableId="members-need"
          caption={title}
          emptyState={<p className="members-need__met">{t('members.ask.refused.other')}</p>}
        />
      )}
    </section>
  );
}
