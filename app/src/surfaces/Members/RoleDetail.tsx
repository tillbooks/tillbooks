/**
 * An open role (US-A24.29, the owner's pick A of 23.12.2026): its name, the people who have it, where it comes from, and
 * ONE WORD PER AREA. A click on a word opens the area's words below it (S19), the two ticks beside them, and the way to
 * the area's single activities.
 *
 * WHAT A WORD MEANS IS THE ENGINE'S. The words an area offers and the word a role reads come with `list_roles`; choosing
 * one sends the word (`set_role_area`), never a list of rights the browser worked out. Only while the person collects
 * changes for «Speichern» (`admin.role_save = button`) is a change read before it is stored, and then by the engine's own
 * module (`roleModel.ts`).
 *
 * A FIXED ROLE HAS NO CONTROL (S3): its words are plain text.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr } from '../../lib/client';
import { useI18n, useT, useTStrict } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { ChevronRightGlyph, StatusWarnGlyph } from '../../components/icons';
import { CheckGlyph } from '../../components/states/glyphs';
import { AreaName, AreaWords } from './AreaWords';
import { RoleAreaMenu } from './RoleAreaMenu';
import { sideWords } from '../Settings/SodPairs';
import { formatLastSeen } from './lastSeen';
import {
  actorLabel,
  areaText,
  collected,
  conflictsByArea,
  pendingAreas,
  draftOf,
  pendingCount,
  saveOf,
  unread,
  tickChosen,
  wordChosen,
  type ActionCatalogue,
  type AreaEntry,
  type AreaState,
  type AreaWord,
  type MemberDto,
  type PendingRole,
  type RoleArea,
  type RoleDto,
  type Tick,
} from './roleModel';

/** One change to a role, as the page asks for it. `Members` turns it into the engine's verb and keeps the way back. */
export type RoleAct =
  | { kind: 'word'; area: RoleArea; word: AreaWord }
  | { kind: 'tick'; area: RoleArea; tick: Tick; on: boolean }
  | { kind: 'rights'; give: string[]; take: string[]; said: string }
  | { kind: 'blocked'; before: string[]; after: string[]; said: string }
  | { kind: 'name'; name: string };

interface HistoryEntry {
  action: string;
  actor: string | null;
  at: string;
}

/** Above this many activities an area shows what is blocked and what the search finds, not everything. */
const SHOW_ALL_UP_TO = 30;

export function RoleDetail({
  role,
  name,
  table,
  originName,
  members,
  catalogue,
  busy,
  saveButton,
  fresh,
  pairLabel,
  onAct,
  onSave,
  onPeople,
  onCopy,
  onViewAs,
  onArchive,
}: {
  role: RoleDto;
  name: string;
  table: readonly AreaEntry[];
  /** The name of the role or template it was copied from, or null. */
  originName: string | null;
  members: readonly MemberDto[];
  catalogue: ActionCatalogue;
  busy: boolean;
  /** `admin.role_save = button`: changes are collected and stored together. */
  saveButton: boolean;
  /** Just created: the name takes the focus. */
  fresh: boolean;
  pairLabel: (pair: string) => string;
  onAct: (act: RoleAct) => Promise<boolean>;
  /** Stores collected changes: the rights in one write, then the blocked activities. */
  onSave: (change: { give: string[]; take: string[]; blocked: { before: string[]; after: string[] } | null }) => Promise<boolean>;
  onPeople: () => void;
  onCopy: () => void;
  /** US-A24.32: look at the company as this role sees it. Absent while `access.preview_as_role` is off. */
  onViewAs?: (() => void) | undefined;
  onArchive: () => void;
}) {
  const t = useT();
  const tStrict = useTStrict();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const nameId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const [draftName, setDraftName] = useState(role.name);
  const [single, setSingle] = useState<RoleArea | null>(null);
  const [pending, setPending] = useState<PendingRole | null>(null);
  const [history, setHistory] = useState<readonly HistoryEntry[] | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  /** The role's blocked actions, read only while `access.action_rights` is on. */
  const [stored, setStored] = useState<readonly string[] | null>(null);

  useEffect(() => setDraftName(role.name), [role.name]);
  useEffect(() => {
    if (!fresh) return;
    nameRef.current?.focus();
    nameRef.current?.select();
  }, [fresh]);

  useEffect(() => {
    if (!catalogue.enabled || role.isFixed || workspaceId === null) return undefined;
    let live = true;
    void client.call('list_actions', { workspaceId, roleId: role.id }).then((r) => {
      if (live && !isErr(r.body)) setStored((r.body as unknown as { blocked?: readonly string[] }).blocked ?? []);
    });
    return () => {
      live = false;
    };
  }, [catalogue.enabled, client, workspaceId, role]);

  useEffect(() => {
    if (!showHistory || workspaceId === null) return undefined;
    let live = true;
    void client.call('role_history', { workspaceId, roleId: role.id }).then((r) => {
      if (live) setHistory(isErr(r.body) ? [] : (r.body as unknown as { entries: readonly HistoryEntry[] }).entries);
    });
    return () => {
      live = false;
    };
  }, [showHistory, client, workspaceId, role]);

  const draft = draftOf(role, stored, pending);
  const rights = draft?.rights ?? new Set(role.capabilities);
  const areas: readonly AreaState[] = draft === null ? (role.areas ?? []) : pendingAreas(draft.rights);
  const blocked = draft?.blocked ?? stored ?? [];
  const editable = !role.isFixed;

  const blockedIn = useMemo(() => {
    const areaOf = new Map(catalogue.actions.map((a) => [a.id, a.area]));
    const count: Record<string, number> = {};
    for (const id of blocked) {
      const area = areaOf.get(id);
      if (area !== undefined) count[area] = (count[area] ?? 0) + 1;
    }
    return count;
  }, [catalogue.actions, blocked]);

  const collect = (next: Set<string>, nextBlocked: string[] | null) => setPending((waiting) => collected(role, stored, next, nextBlocked, waiting));

  function chooseWord(area: RoleArea, word: AreaWord) {
    if (saveButton) collect(wordChosen(area, word, rights), draft?.blocked ?? null);
    else void onAct({ kind: 'word', area, word });
  }
  function chooseTick(area: RoleArea, tick: Tick, on: boolean) {
    if (saveButton) collect(tickChosen(area, tick, on, rights), draft?.blocked ?? null);
    else void onAct({ kind: 'tick', area, tick, on });
  }
  function chooseRight(right: string, on: boolean) {
    const next = new Set(rights);
    if (on) next.add(right);
    else next.delete(right);
    if (saveButton) return collect(next, draft?.blocked ?? null);
    return void onAct({ kind: 'rights', give: on ? [right] : [], take: on ? [] : [right], said: `${tStrict(`capability.${right}`)}: ${t(on ? 'members.area.given' : 'members.area.taken')}` });
  }
  function chooseAction(id: string, allowed: boolean) {
    const next = allowed ? blocked.filter((b) => b !== id) : [...blocked, id];
    if (saveButton) return collect(new Set(rights), next);
    return void onAct({ kind: 'blocked', before: [...blocked], after: next, said: `${sideWords(locale, id)}: ${t(allowed ? 'members.area.given' : 'members.area.taken')}` });
  }

  const waiting = draft === null ? 0 : pendingCount(draft.change, table);

  function storeName() {
    const next = draftName.trim();
    if (next === '' || next === role.name) return setDraftName(role.name);
    return void onAct({ kind: 'name', name: next }).then((done) => {
      if (!done) setDraftName(role.name);
    });
  }

  const inConflict = conflictsByArea(role, table, catalogue);
  const singleEntry = single === null ? undefined : table.find((e) => e.id === single);

  return (
    <div className="role-open">
      <div className="role-open__tools">
        {editable && !role.isBuiltin && (
          <input
            id={nameId}
            ref={nameRef}
            className="field role-open__name"
            aria-label={t('members.roles.name')}
            value={draftName}
            disabled={busy && fresh}
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={storeName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                e.stopPropagation();
                setDraftName(role.name);
              }
            }}
          />
        )}
        {role.memberCount > 0 && (
          <button type="button" className="members-rolelink role-open__people" onClick={onPeople}>
            {t(role.memberCount === 1 ? 'members.roles.personOne' : 'members.roles.personMany', { count: role.memberCount })}
            <ChevronRightGlyph size={14} aria-hidden="true" />
          </button>
        )}
        <span className="role-open__acts">
        {role.changedAt !== undefined && (
          <IconButton icon="history" small context={name} aria-expanded={showHistory} onClick={() => setShowHistory((o) => !o)} />
        )}
        {onViewAs !== undefined && <IconButton icon="show" small name={t('members.roles.viewAs')} context={name} onClick={onViewAs} />}
        <IconButton icon="copy" small name={t('members.roles.copy')} context={name} disabled={busy} onClick={onCopy} />
        {editable && !role.isBuiltin && (
          <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={onArchive}>
            {t('members.roles.archive')}
          </button>
        )}
        </span>
      </div>

      {originName !== null && role.origin !== undefined && (
        <p className="role-open__origin">
          <span>{t(role.origin.differs.length === 0 ? 'members.roles.originSame' : 'members.roles.originDiffers', { source: originName })}</span>
          {role.origin.differs.map((area) => {
            const state = (role.areas ?? []).find((a) => a.area === area);
            return (
              <span key={area} className="role-open__chip">
                {tStrict(`members.areaName.${area}`)}
                {state !== undefined && `: ${areaText(state, 0, t)}`}
              </span>
            );
          })}
        </p>
      )}

      {(role.conflicts ?? []).map((pair, index, all) => {
        const parts = pair.split('+');
        const held = parts.filter((item) => rights.has(item));
        const ofActions = (p: string) => p.split('+').some((item) => !rights.has(item));
        const acts = parts.filter((item) => !rights.has(item));
        return (
          <div key={pair} className="role-open__conflict">
            <StatusWarnGlyph size={16} />
            <span>{t('members.roles.conflictIn', { pair: pairLabel(pair) })}</span>
            {editable &&
              draft === null &&
              held.map((right) => (
                <button
                  key={right}
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={busy}
                  onClick={() => void onAct({ kind: 'rights', give: [], take: [right], said: `${tStrict(`capability.${right}`)}: ${t('members.area.taken')}` })}
                >
                  {t('members.roles.takeRight', { right: tStrict(`capability.${right}`) })}
                </button>
              ))}
            {editable &&
              draft === null &&
              stored !== null &&
              acts.map((id) => (
                <button key={id} type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => chooseAction(id, false)}>
                  {t('members.roles.takeRight', { right: sideWords(locale, id) })}
                </button>
              ))}
            {/* Two single activities in one role: only single rights keep them apart, so the way there is offered. */}
            {editable && acts.length > 0 && !catalogue.enabled && all.findIndex(ofActions) === index && <ActionRightsOff />}
          </div>
        );
      })}

      {showHistory && (
        <ul className="role-open__history" aria-label={t('members.roles.history')}>
          {(history ?? []).map((h, i) => (
            <li key={`${h.at}-${i}`}>
              <span className="role-open__when">{formatLastSeen(h.at, 'date', new Date(), t)}</span>
              <span>{t(`members.roles.act.${KNOWN_ACTS.has(h.action) ? h.action : 'update'}`)}</span>
              <span className="role-open__who">{actorLabel(h.actor, members, t)}</span>
            </li>
          ))}
        </ul>
      )}

      {editable ? (
        <ul className="role-areas" aria-label={t('members.roles.areas', { role: name })}>
          {areas.map((state) => {
            const entry = table.find((e) => e.id === state.area);
            if (entry === undefined) return null;
            return (
              <li key={state.area} className="role-areas__row">
                <AreaName entry={entry} />
                <RoleAreaMenu
                  entry={entry}
                  state={state}
                  rights={rights}
                  blocked={blockedIn[state.area] ?? 0}
                  warn={inConflict.has(state.area)}
                  busy={busy}
                  onWord={chooseWord}
                  onTick={chooseTick}
                  onSingle={setSingle}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <AreaWords areas={areas} table={table} label={t('members.roles.areas', { role: name })} />
      )}

      {singleEntry !== undefined && editable && (
        <SingleActivities
          key={singleEntry.id}
          entry={singleEntry}
          borrowed={table.find((e) => e.rights.some((r) => r.id === singleEntry.readWith))}
          rights={rights}
          catalogue={catalogue}
          blocked={blocked}
          ready={!catalogue.enabled || stored !== null}
          busy={busy}
          onRight={chooseRight}
          onAction={chooseAction}
          onClose={() => setSingle(null)}
        />
      )}

      {draft !== null && (
        <div className="role-open__pending" role="group" aria-label={t('members.roles.pendingAria')}>
          <span aria-live="polite">{t(waiting === 1 ? 'members.roles.pendingOne' : 'members.roles.pendingMany', { count: waiting })}</span>
          <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => setPending(null)}>
            {t('members.roles.discard')}
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy || unread(stored, pending)}
            onClick={() => {
              void onSave(saveOf(draft, stored)).then((done) => {
                if (done) setPending(null);
              });
            }}
          >
            {t('members.roles.save')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Blocking a single activity is off in this company (`access.action_rights`): the way to that setting. */
function ActionRightsOff() {
  const t = useT();
  return (
    <Link className="btn btn--ghost btn--sm" to="/settings/zugriff?focus=access.action_rights">
      {t('members.area.actionsOff')}
      <ChevronRightGlyph size={14} aria-hidden="true" />
    </Link>
  );
}

/** The acts the audit log names on a role (`role_def`). */
const KNOWN_ACTS = new Set(['create', 'update', 'archive', 'set_action_rights', 'cancel_right_given']);

/**
 * One area's single activities: its rights, each with the step it stands on, and, while the company lets a role block
 * single actions (`access.action_rights`), the actions those rights open. Off, one link says so and leads to the setting.
 */
export function SingleActivities({
  entry,
  roleName,
  borrowed,
  rights,
  catalogue,
  blocked,
  ready,
  busy,
  onRight,
  onAction,
  onClose,
}: {
  entry: AreaEntry;
  /** In the comparison several roles are on the screen: whose activities these are. */
  roleName?: string;
  /** The area whose reading right this one is read with: held there, said here, changed there. */
  borrowed: AreaEntry | undefined;
  rights: ReadonlySet<string>;
  catalogue: ActionCatalogue;
  blocked: readonly string[];
  ready: boolean;
  busy: boolean;
  onRight: (right: string, on: boolean) => void;
  onAction: (id: string, allowed: boolean) => void;
  onClose: () => void;
}) {
  const t = useT();
  const tStrict = useTStrict();
  const { locale } = useI18n();
  const headRef = useRef<HTMLHeadingElement | null>(null);
  const [query, setQuery] = useState('');
  useEffect(() => headRef.current?.focus(), []);

  const open = useMemo(
    () =>
      catalogue.enabled
        ? catalogue.actions
            .filter((a) => a.area === entry.id && (a.capabilities ?? []).length > 0 && (a.capabilities ?? []).every((c) => rights.has(c)))
            .map((a) => ({ id: a.id, label: sideWords(locale, a.id) }))
            .sort((a, b) => a.label.localeCompare(b.label))
        : [],
    [catalogue, entry.id, rights, locale],
  );
  const wanted = query.trim().toLowerCase();
  const long = open.length > SHOW_ALL_UP_TO;
  const shown = open.filter((a) => (wanted === '' ? !long || blocked.includes(a.id) : a.label.toLowerCase().includes(wanted) || a.id.includes(wanted)));

  return (
    <section className="role-single" aria-label={t('members.area.singleTitle', { area: tStrict(`members.areaName.${entry.id}`) })}>
      <div className="role-single__head">
        <h3 ref={headRef} tabIndex={-1}>
          {tStrict(`members.areaName.${entry.id}`)}
          {roleName !== undefined && `, ${roleName}`}
        </h3>
        <span className="role-open__space" />
        {!catalogue.enabled && <ActionRightsOff />}
        {long && (
          <input
            className="field role-single__search"
            type="search"
            aria-label={t('members.roles.actionSearch')}
            placeholder={t('members.roles.actionSearch')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        <IconButton icon="close" small context={tStrict(`members.areaName.${entry.id}`)} onClick={onClose} />
      </div>
      <ul className="role-single__list">
        {borrowed !== undefined && entry.readWith !== undefined && rights.has(entry.readWith) && (
          <li className="role-single__borrowed">
            <CheckGlyph size={16} aria-hidden="true" />
            <span className="role-single__name">{tStrict(`capability.${entry.readWith}`)}</span>
            <span className="role-single__step">{tStrict(`members.areaName.${borrowed.id}`)}</span>
          </li>
        )}
        {entry.rights.map((r) => (
          <li key={r.id}>
            <label title={r.id}>
              <input type="checkbox" checked={rights.has(r.id)} disabled={busy} onChange={(e) => onRight(r.id, e.target.checked)} />
              <span className="role-single__name">{tStrict(`capability.${r.id}`)}</span>
              <span className="role-single__step">{t(`members.step.${r.step}`)}</span>
            </label>
          </li>
        ))}
      </ul>
      {ready && shown.length > 0 && (
        <ul className="role-single__list role-single__list--actions" aria-label={t('members.roles.actions')}>
          {shown.map((a) => (
            <li key={a.id}>
              <label title={a.id}>
                <input type="checkbox" checked={!blocked.includes(a.id)} disabled={busy} onChange={(e) => onAction(a.id, e.target.checked)} />
                <span className="role-single__name">{a.label}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
