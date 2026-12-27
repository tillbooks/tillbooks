/**
 * A24, the Zugriff surface: who may open these books, and what each role may do.
 *
 * TWO TABS AND NOT TWO SCREENS. Members is the daily question ("who has access?"), Roles is the
 * rare one ("what does bookkeeper mean here?"), and the second is only ever reached because of the
 * first. Two rail items would put a screen an operator opens twice a year next to the one they open
 * twice a month, and the canon's "relabel, remove, merge, reorder before you add" applies to rail
 * items harder than to anything else.
 *
 * THE ROLES TAB IS HIDDEN, NOT DISABLED, for an actor without `manage_members`. A control that would
 * always reject on click is worse than no control: it teaches the operator that the product is full
 * of things they cannot do, and it costs a click to learn nothing. The Members tab stays visible for
 * everyone, because "who else can see my books" is a legitimate question for a viewer to ask.
 *
 * THE UNPROVISIONED STATE IS SAID OUT LOUD rather than dressed as an owner grant. A workspace nobody
 * has claimed shows a notice explaining that everything is currently open and that the first invite
 * makes the caller the owner. Rendering it as "you are the owner" would be a claim the database does
 * not hold, which is the exact family of defect this whole capability was built to end.
 *
 * NO CAPABILITY SLUG REACHES THE SCREEN. `manage_master_data` renders as "Stammdaten verwalten"
 * through `tStrict`, so an untranslated capability throws in dev instead of leaking a machine label
 * into a Treuhänder's screenshot. The slug survives only in the tooltip on the fixed-role badge,
 * where an operator debugging a denial genuinely wants the name the engine used.
 *
 * ## THE PICK OF 23.12.2026 (US-A24.29, US-A24.88)
 *
 * A role opens below its own line as ONE WORD PER AREA (`RolesPanel`, `RoleDetail`); what a word means is the engine's.
 * Ticked people get one role, one last day or a pause together (`BulkBar`, `set_members`). Every change is stored at once
 * and taken back from its toast (S24); taking somebody's access away and archiving a role have no way back in one step, so
 * they ask first, with the consequence sentence an approver of the same write reads.
 *
 * The invite form declares the member's KIND (Person or Agent, D123) and is DISABLED in local mode with the go-online
 * notice as its reason (the engine mints on every invite, so a local form minted dead tokens); a re-invite after an
 * expired invite re-arms the pending row (`members.ts`), which the feedback names.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { currentRoleView, startRoleView } from '../../lib/role-view';
import { useSetting } from '../../lib/useSetting';
import { usePref } from '../../lib/prefs';
import { useHasRoom, usePhone } from '../Journal/usePhone';
import { DateField } from '../../components/DateField';
import { HeaderFilterButton, useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { CalendarGlyph, ChevronRightGlyph, StatusPendingGlyph, StatusWarnGlyph, VOCABULARY } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { MemberDetail, swissDay } from './MemberDetail';
import { formatLastSeen, type LastSeenFormat } from './lastSeen';
import { sideOptions, sideWords } from '../Settings/SodPairs';
import { BulkBar } from './BulkBar';
import { RolesPanel } from './RolesPanel';
import { RolesCompare } from './RolesCompare';
import type { RoleAct } from './RoleDetail';
import { copyName, personLabel, roleLabel, type ActionCatalogue, type AreaEntry, type MemberDto, type RoleDto, type RoleTemplateDto, difference } from './roleModel';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useCapabilities, CAP } from '../../lib/capabilities';
import { useI18n, useT, useTStrict } from '../../i18n';
import { useConsequence } from '../../lib/approval-tiers';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { ActionFeedback } from '../../components/ActionFeedback';
import { Modal } from '../../components/Modal';
import { CopyButton } from '../../components/CopyButton';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { HeadSearch } from '../../components/HeadSearch';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { useUndoToast } from '../../components/UndoToast';
import { type Hint } from '../../components/HintsChip';
import { IconButton } from '../../components/IconButton';
import { Segmented } from '../../components/Segmented';
import { Tabs, type TabItem } from '../../components/Tabs';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Status } from '../../components/Status';
import { StudioKeySection } from './StudioKeySection';
import { AskField } from './AskField';
import { AskNeed, type NeedProposal } from './AskNeed';
import { askLines, readAsk, sentence, type Ask, type AskItem, type AskLine, type AskSources } from './askModel';
import './Members.css';
import { PageExplain } from '../../components/PageExplain';

/** Mint an idempotency key for one write attempt (§H-IDEMPOTENT): a retry with the same key never double-acts. */
function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

/** The revoke confirm is consequential. Held as a value, the DataBackup precedent, so the
 *  modal-role source guard never sees a literal role attribute. */
const ALERT_DIALOG = 'alertdialog' as const;

const CrossGlyph = VOCABULARY.close.glyph;

/** The two member kinds the invite form offers (§H-ENUM mirror of `MEMBER_KINDS`). */
type MemberKind = 'human' | 'agent';

type Tab = 'members' | 'roles';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | {
      kind: 'ok';
      members: readonly MemberDto[];
      roles: readonly RoleDto[];
      /** The engine's areas, in their order, with the words, ticks and rights of each (US-A24.29). */
      table: readonly AreaEntry[];
      templates: readonly RoleTemplateDto[];
      catalogue: ActionCatalogue;
    };

interface Feedback {
  text: string;
  /** The invite token, on a successful invite only: TILL prepares, the operator delivers. */
  token?: string;
}

/** What a `set_members` call changes for one person; its answer's `before` has the same shape. */
interface MemberChange {
  memberId: string;
  role?: string;
  expiresOn?: string | null;
  suspended?: boolean;
}

/** What `set_role_area` answers of one change; `noWayBack` names the pairs that refuse its undoing (US-A24.54). */
interface RightsAnswer {
  given: string[];
  taken: string[];
  blocked?: string[];
  unblocked?: string[];
  noWayBack?: string[];
}

export function Members() {
  const t = useT();
  const tStrict = useTStrict();
  const { locale } = useI18n();
  // D156: the engine's one consequence for the revoke, the sentence an approver of the same write reads.
  const revokeConsequence = useConsequence('revoke_member');
  const archiveConsequence = useConsequence('archive_role');
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();
  const [profileHintSeen, setProfileHintSeen] = usePref<boolean>('access.profile_hint_seen');
  const inviteEmailId = useId();
  const inviteRoleId = useId();
  const revokeBodyId = useId();
  const archiveBodyId = useId();

  const [tab, setTab] = useState<Tab>('members');
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('bookkeeper');
  const [inviteKind, setInviteKind] = useState<MemberKind>('human');
  /** J6.5 / F-11: the member a "Zugriff entziehen" press is asking about, until the confirm answers. */
  const [revokeTarget, setRevokeTarget] = useState<MemberDto | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<RoleDto | null>(null);
  const [openRole, setOpenRole] = useState<string | null>(null);
  /** The role just created: first in its list, its name focused, until another row opens. */
  const [freshRole, setFreshRole] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState('');
  /** «n Personen ›» on a role: the people list shows that role's people. */
  const [onlyRole, setOnlyRole] = useState<string | null>(null);
  /** The question field's line (`admin.ask_field`), and which half of a question's answer is shown. */
  const [askText, setAskText] = useState('');
  const [askSide, setAskSide] = useState<'may' | 'mayNot'>('may');
  /** The roles that block the activity asked about, read only while `access.action_rights` is on. */
  const [blockedIn, setBlockedIn] = useState<{ action: string; roles: ReadonlySet<string> } | null>(null);
  const [askField] = usePref<string>('admin.ask_field');
  const [roleSave] = usePref<string>('admin.role_save');
  const [bulkBar] = usePref<string>('admin.bulk_bar');
  const phone = usePhone();
  /** The roles as a list or side by side (view B), which ones, and whether only their differences. */
  const [rolesView, setRolesView] = usePref<string>('admin.roles_view');
  const [onlyDifferences, setOnlyDifferences] = usePref<boolean>('admin.compare_differences');
  const [compared, setCompared] = usePref<readonly string[]>('admin.compare_roles');
  const [showEmail, setShowEmail] = usePref<boolean>('admin.show_email');
  const [showLastActive, setShowLastActive] = usePref<boolean>('admin.show_last_active');
  const previewAsRole = useSetting(workspaceId, 'access.preview_as_role');
  const undo = useUndoToast();
  /** «Personen zuerst»: the invite row shows after Einladen in the head, never as standing furniture. */
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteExpires, setInviteExpires] = useState<string | null>(null);
  const [openMember, setOpenMember] = useState<string | null>(null);
  /** The «n Konflikte» chip narrows the roster to the members it counts. */
  const [onlyConflicts, setOnlyConflicts] = useState(false);

  const canManage = caps.can(CAP.manageMembers);

  /**
   * M03 invite (N4b), S4.2: on a LOCAL instance an invite is redeemable by nobody (no second human
   * can authenticate), so the invite form carries a go-online notice naming the precondition and
   * linking the Hosting journey. Rendered only when `whoami` has answered AND names this session a
   * local one; in served mode the notice is ABSENT (the S4.2 acceptance), and while `whoami` is
   * unanswered nothing renders rather than a guess.
   */
  const localMode = caps.whoami !== null && (caps.whoami.identitySource ?? 'local_client') === 'local_client';

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    // A re-read keeps what is on the screen: the open row and the scroll place stay where the person is working.
    setState((s) => (s.kind === 'ok' ? s : { kind: 'loading' }));
    const [membersResponse, rolesResponse, actionsResponse] = await Promise.all([
      client.call('list_members', { workspaceId }),
      client.call('list_roles', { workspaceId }),
      client.call('list_actions', { workspaceId }),
    ]);
    const actionsBody = isErr(actionsResponse.body)
      ? null
      : (actionsResponse.body as unknown as Partial<ActionCatalogue>);
    if (isErr(membersResponse.body)) return setState({ kind: 'error', error: membersResponse.body });
    if (isErr(rolesResponse.body)) return setState({ kind: 'error', error: rolesResponse.body });
    const membersBody = membersResponse.body as unknown as { members: readonly MemberDto[] };
    const rolesBody = rolesResponse.body as unknown as {
      roles: readonly RoleDto[];
      areas?: readonly AreaEntry[];
      templates?: readonly RoleTemplateDto[];
    };
    setState({
      kind: 'ok',
      members: membersBody.members,
      roles: rolesBody.roles,
      table: rolesBody.areas ?? [],
      templates: rolesBody.templates ?? [],
      catalogue: { enabled: actionsBody?.enabled === true, actions: actionsBody?.actions ?? [] },
    });
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const labelOfRole = (role: RoleDto): string => roleLabel(role, tStrict, role.id);

  // --- The question field (US-A24.89) ---------------------------------------------------------------------------------
  const askOn = askField === 'on' && state.kind === 'ok';
  const askSources = useMemo((): AskSources => {
    const words = { locale, who: t('members.ask.who'), should: t('members.ask.should'), not: t('members.ask.not'), butNot: t('members.ask.butNot'), and: t('members.ask.and') };
    if (!askOn || state.kind !== 'ok') return { words, rights: [], actions: [], people: [] };
    const known = new Map(state.catalogue.actions.map((a) => [a.id, a]));
    const offered = sideOptions(locale);
    const names = state.members.map((m) => personLabel(m, t));
    return {
      words,
      rights: offered.filter((o) => o.group === 'rights').map(({ id, label }) => ({ id, label })),
      actions: offered.filter((o) => o.group === 'actions' && known.has(o.id)).map(({ id, label }) => ({ id, label })),
      // Two people with one name are told apart by their address.
      people: !canManage
        ? []
        : state.members
            .map((m, i) => ({ memberId: m.memberId, name: names.filter((n) => n === names[i]).length > 1 && m.email !== null ? `${names[i]} (${m.email})` : (names[i] as string), owner: m.role === 'owner' }))
            .sort((a, b) => Number(a.owner) - Number(b.owner) || a.name.localeCompare(b.name))
            .map(({ memberId, name }) => ({ memberId, name })),
    };
  }, [askOn, state, canManage, locale, t]);
  const read = useMemo(() => readAsk(askOn ? askText : '', askSources), [askOn, askText, askSources]);
  const lines = useMemo(() => askLines(read, askSources), [read, askSources]);
  const ask: Ask | null = read.stage === 'open' ? null : read.ask;
  const askedAction = ask?.kind === 'who' && ask.action && state.kind === 'ok' && state.catalogue.enabled ? ask.item.id : null;
  useEffect(() => {
    if (askedAction === null || workspaceId === null || state.kind !== 'ok') return undefined;
    let live = true;
    const roles = state.roles.filter((r) => !r.archived && !r.isFixed).map((r) => r.id);
    void Promise.all(roles.map((roleId) => client.call('list_actions', { workspaceId, roleId, query: askedAction }))).then((answers) => {
      if (!live) return;
      const blocked = roles.filter((_, i) => {
        const body = answers[i]?.body;
        return body !== undefined && !isErr(body) && ((body as unknown as { blocked?: readonly string[] }).blocked ?? []).includes(askedAction);
      });
      setBlockedIn({ action: askedAction, roles: new Set(blocked) });
    });
    return () => {
      live = false;
    };
  }, [askedAction, client, workspaceId, state]);

  /** Does this role hold what is asked? A right by its name; an activity by every right it needs, unless the role blocks it. */
  function roleMay(role: RoleDto | undefined, item: AskItem, action: boolean): boolean {
    if (role === undefined || state.kind !== 'ok') return false;
    if (!action) return role.capabilities.includes(item.id);
    const needs = state.catalogue.actions.find((a) => a.id === item.id)?.capabilities ?? [];
    return needs.length > 0 && needs.every((c) => role.capabilities.includes(c)) && !(blockedIn?.action === item.id && blockedIn.roles.has(role.id));
  }
  /** Who may do it now: a paused, ended or open invitation holds nothing, whatever its role says. */
  const memberMay = (m: MemberDto, item: AskItem, action: boolean): boolean => m.status === 'active' && state.kind === 'ok' && roleMay(state.roles.find((r) => r.id === m.role), item, action);

  /** The end of a line in the field's list: how many may, or whether this person may today. */
  function besideLine(line: AskLine): string {
    if (state.kind !== 'ok' || line.item === undefined) return '';
    const item = line.item;
    if (line.person === undefined) return String(state.members.filter((m) => memberMay(m, item, line.action === true)).length);
    const member = state.members.find((m) => m.memberId === line.person?.memberId);
    return member !== undefined && roleMay(state.roles.find((r) => r.id === member.role), item, false) ? t('members.ask.already') : t('members.ask.notYet');
  }

  /**
   * A control rests while its write runs, and a control that rests loses the keyboard. So the place is kept and given
   * back: the same control, else the head of the list (the bar of ticked people is gone once its act is done).
   */
  const place = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (busy || place.current === null || (document.activeElement !== null && document.activeElement !== document.body)) return;
    const back = place.current.isConnected ? place.current : document.querySelector<HTMLElement>('.members [role="tabpanel"]:not([hidden]) thead input[type="checkbox"]');
    back?.focus({ preventScroll: true });
  }, [busy, state, ticked]);

  /**
   * Run one write, then re-read the lists and `whoami`. Answers the engine's body, or null when it refused (said in the
   * toast, nothing changed).
   *
   * The `whoami` refresh is the load-bearing half. A role change takes effect on the member's next engine call, so the
   * only thing that could be stale after one is this browser's own copy of the capability answer.
   */
  async function write(action: string, input: Record<string, unknown>, refusedText: (error: Err) => string = errorText): Promise<Record<string, unknown> | null> {
    if (workspaceId === null) return null;
    const at = document.activeElement;
    if (at instanceof HTMLElement && at.closest('.members') !== null) place.current = at;
    setBusy(true);
    const response = await client.call(action, { workspaceId, ...input });
    setBusy(false);
    if (isErr(response.body)) {
      const error = response.body;
      const inUse = error.error === 'role_in_use' && typeof error.roleId === 'string' ? error.roleId : null;
      undo.refuse(refusedText(error), inUse === null ? undefined : { label: t('members.roles.showPeople'), run: () => showPeopleOf(inUse) });
      return null;
    }
    caps.refresh();
    await load();
    return response.body as unknown as Record<string, unknown>;
  }

  /** One act and its way back: the toast says what happened, «Rückgängig» runs the earlier value. */
  async function act(action: string, input: Record<string, unknown>, said: string, back?: { action: string; input: Record<string, unknown> }): Promise<boolean> {
    const body = await write(action, input);
    if (body === null) return false;
    undo.say(said, back === undefined || (body as { noWayBack?: unknown }).noWayBack !== undefined ? undefined : async () => (await write(back.action, back.input)) !== null);
    return true;
  }

  async function invite() {
    const body = (await write('invite_member', {
      email: inviteEmail,
      role: inviteRole,
      kind: inviteKind,
      ...(inviteExpires === null ? {} : { expiresOn: inviteExpires }),
      idempotencyKey: newIdempotencyKey(),
    })) as { token?: string; replacedExpired?: boolean } | null;
    if (body === null) return;
    // J8.8: a re-invite that re-armed an expired pending row says so, so the owner knows the old code is dead.
    setFeedback({ text: t(body.replacedExpired === true ? 'members.reinvited' : 'members.invited'), ...(body.token === undefined ? {} : { token: body.token }) });
    setInviteEmail('');
    setInviteExpires(null);
  }

  /** Several people, one act (US-A24.88): all or nothing; its answer's `before` is the way back. */
  async function changeTicked(change: Omit<MemberChange, 'memberId'>, said: (count: number) => string) {
    const changes = [...ticked].map((memberId) => ({ memberId, ...change }));
    const body = (await write('set_members', { changes }, (error) => {
      const who = state.kind === 'ok' ? state.members.find((m) => m.memberId === error.memberId) : undefined;
      return who === undefined ? errorText(error) : t('members.bulk.refused', { name: personLabel(who, t), why: errorText(error) });
    })) as { changed: number; before: MemberChange[]; noWayBack?: string[] } | null;
    if (body === null) return;
    setTicked(new Set());
    if (body.changed === 0) return undo.say(t('members.bulk.nothing'));
    return undo.say(said(body.changed), body.noWayBack !== undefined ? undefined : async () => (await write('set_members', { changes: body.before })) !== null);
  }

  /** The way back of one change to a role: exactly what the answer says moved. None where the engine would refuse it. */
  function wayBack(roleId: string, body: RightsAnswer): (() => Promise<boolean>) | undefined {
    const moved = [body.given, body.taken, body.blocked ?? [], body.unblocked ?? []].some((list) => list.length > 0);
    if (!moved || body.noWayBack !== undefined) return undefined;
    const blocks = body.blocked === undefined && body.unblocked === undefined ? {} : { block: body.unblocked ?? [], unblock: body.blocked ?? [] };
    return async () => (await write('set_role_area', { roleId, rights: { give: body.taken, take: body.given, ...blocks } })) !== null;
  }

  async function changeRole(role: RoleDto, change: RoleAct): Promise<boolean> {
    const name = labelOfRole(role);
    if (change.kind === 'name') {
      return act('define_role', { roleId: role.id, name: change.name, idempotencyKey: newIdempotencyKey() }, t('members.roles.renamed', { name: change.name }), {
        action: 'define_role',
        input: { roleId: role.id, name: role.name, idempotencyKey: newIdempotencyKey() },
      });
    }
    if (change.kind === 'blocked') {
      // Only what this person moved, never the list as this page read it: a block somebody added meanwhile stays.
      const { give: block, take: unblock } = difference(change.before, change.after);
      const body = (await write('set_role_area', { roleId: role.id, rights: { block, unblock } })) as RightsAnswer | null;
      if (body === null) return false;
      undo.say(`${name}: ${change.said}`, wayBack(role.id, body));
      return true;
    }
    const input =
      change.kind === 'word'
        ? { area: change.area, word: change.word }
        : change.kind === 'tick'
          ? { area: change.area, [change.tick]: change.on }
          : { rights: { give: change.give, take: change.take } };
    const body = (await write('set_role_area', { roleId: role.id, ...input })) as RightsAnswer | null;
    if (body === null) return false;
    const what =
      change.kind === 'rights'
        ? change.said
        : `${tStrict(`members.areaName.${change.area}`)}: ${change.kind === 'word' ? t(`members.word.${change.word}`) : `${t(`members.step.${change.tick}`)} ${t(change.on ? 'members.area.given' : 'members.area.taken')}`}`;
    // «kein Zugang» takes the ticks beside the word too, and says so.
    const before = change.kind === 'word' && change.word === 'kein' ? role.areas?.find((x) => x.area === change.area) : undefined;
    const ticks = (['export', 'verwalten'] as const).filter((x) => before?.[x] === 'all' || before?.[x] === 'some').map((x) => t(`members.step.${x}`));
    const said = ticks.length === 0 ? what : `${what}, ${t('members.area.alsoTaken', { ticks: ticks.join(', ') })}`;
    undo.say(role.memberCount > 1 ? t('members.roles.saidFor', { role: name, what: said, count: role.memberCount }) : `${name}: ${said}`, wayBack(role.id, body));
    return true;
  }

  /** «Speichern» (`admin.role_save = button`): the rights and the blocked activities in ONE act, all or nothing. */
  async function saveRole(role: RoleDto, change: { give: string[]; take: string[]; blocked: { before: string[]; after: string[] } | null }): Promise<boolean> {
    const { give: block, take: unblock } = change.blocked === null ? { give: [], take: [] } : difference(change.blocked.before, change.blocked.after);
    if (change.give.length + change.take.length + block.length + unblock.length === 0) return true;
    const body = (await write('set_role_area', { roleId: role.id, rights: { give: change.give, take: change.take, block, unblock } })) as RightsAnswer | null;
    if (body === null) return false;
    const back = wayBack(role.id, body);
    if (back !== undefined || body.noWayBack !== undefined) undo.say(t('members.roles.saved', { role: labelOfRole(role) }), back);
    return true;
  }

  /** A new role is a copy: of a role (its rights and blocks) or of a template. It opens first in the list, its name ready. */
  async function newRole(from: { fromRoleId: string } | { template: string }, source: string) {
    if (state.kind !== 'ok') return;
    const name = copyName(source, state.roles.filter((r) => !r.archived).map(labelOfRole));
    const body = (await write('copy_role', { ...from, name, idempotencyKey: newIdempotencyKey() })) as { roleId: string } | null;
    if (body === null) return;
    setTab('roles');
    setSearch('');
    setOnlyConflicts(false);
    if (rolesView === 'compare') void setRolesView('list');
    setFreshRole(body.roleId);
    setOpenRole(body.roleId);
    undo.say(t('members.roles.created', { role: name }), async () => (await write('archive_role', { roleId: body.roleId, idempotencyKey: newIdempotencyKey() })) !== null);
  }

  /** One way of a need, carried out by the verb that owns it. A new role and its person are one act and one way back. */
  async function applyNeed(need: Extract<Ask, { kind: 'need' }>, p: NeedProposal, name: string): Promise<void> {
    if (state.kind !== 'ok') return;
    const memberId = need.person.memberId;
    const who = need.person.name;
    if (p.action === 'set_role') {
      const member = state.members.find((m) => m.memberId === memberId);
      const role = state.roles.find((r) => r.id === p.roleId);
      if (member === undefined) return;
      await act('set_role', p.input, `${who}: ${roleLabel(role, tStrict, p.roleId)}`, { action: 'set_role', input: { memberId, role: member.role } });
      return;
    }
    if (p.action === 'set_role_area') {
      const body = (await write('set_role_area', p.input)) as RightsAnswer | null;
      if (body === null) return;
      const role = labelOf(p.roleId);
      const what = sentence(need.person, need.may, need.mayNot, askSources.words);
      undo.say(p.people > 1 ? t('members.roles.saidFor', { role, what, count: p.people }) : `${role}: ${what}`, wayBack(p.roleId, body));
      return;
    }
    const body = (await write('copy_role', { ...p.input, name, idempotencyKey: newIdempotencyKey() })) as { roleId: string; before?: { memberId: string; role: string }; noWayBack?: string[] } | null;
    if (body === null) return;
    if (body.noWayBack !== undefined) return undo.say(`${who}: ${name}`);
    let given = body.before;
    undo.say(`${who}: ${name}`, async () => {
      if (given !== undefined) {
        if ((await write('set_role', given)) === null) return false;
        given = undefined;
      }
      return (await write('archive_role', { roleId: body.roleId, idempotencyKey: newIdempotencyKey() })) !== null;
    });
  }
  const labelOf = (roleId: string): string => roleLabel(state.kind === 'ok' ? state.roles.find((r) => r.id === roleId) : undefined, tStrict, roleId);

  function showPeopleOf(roleId: string) {
    setAskText('');
    setOnlyRole(roleId);
    setOnlyConflicts(false);
    setSearch('');
    setTab('members');
  }

  function showRole(roleId: string) {
    setFreshRole(null);
    setSearch('');
    setOnlyConflicts(false);
    setTab('roles');
    // An open role stands in the list; the comparison has its words, not its people, origin and history.
    if (rolesView === 'compare') void setRolesView('list');
    setOpenRole(roleId);
  }

  /** A rejection in the operator's words. Every code A24 can answer with has its own sentence. */
  function errorText(error: Err): string {
    const known = [
      'permission_denied',
      'last_owner',
      'already_member',
      'unknown_role',
      'unknown_capability',
      'builtin_fixed',
      'role_in_use',
      'member_not_found',
      'role_not_found',
      'invite_expired',
      'invite_not_found',
      'actor_already_bound',
      'member_kind_mismatch',
      'grant_exceeds_own_rights',
      'sod_conflict',
      'owner_only',
      'own_role',
      'self_bound',
      'person_only',
      'area_read_elsewhere',
      'member_role_moved',
    ];
    if (!known.includes(error.error)) return t('members.error.generic');
    if (error.error === 'permission_denied') {
      const capability = typeof error.capability === 'string' ? error.capability : null;
      return capability === null
        ? t('members.error.permission_denied')
        : t('members.error.permissionNamed', { capability: tStrict(`capability.${capability}`) });
    }
    if (error.error === 'unknown_capability') {
      const capability = typeof error.capability === 'string' ? error.capability : '';
      return t('members.error.unknown_capability', { capability });
    }
    if (error.error === 'area_read_elsewhere') {
      return t('members.error.area_read_elsewhere', { capability: typeof error.capability === 'string' ? tStrict(`capability.${error.capability}`) : '' });
    }
    return refusalText(t, error, { own: 'members.error' });
  }

  if (workspaceId === null) {
    return (
      <section className="members" aria-labelledby="members-title">
        <SurfaceHeader title={t('members.title')} titleId="members-title" help={<SurfaceHelp surface="Members" />} />
        <NoWorkspaceState body={t('members.noWorkspaceHint')} />
        <StudioKeySection />
        {undo.toast}
      </section>
    );
  }

  const assignable = state.kind === 'ok' ? state.roles.filter((r) => !r.archived) : [];
  /** A separated pair in words: a right by its name, an action by the palette's. */
  const pairLabel = (pair: string) =>
    pair
      .split('+')
      .map((item) => sideWords(locale, item))
      .join(t('members.pairJoin'));
  /** A plain line in the field searches the people, unless it only finds rights. */
  const peopleSearch = !askOn ? search : read.stage === 'open' && (lines.length === 0 || lines.some((l) => l.group === 'someone') || state.members.some((m) => (m.email ?? '').includes(read.rest))) ? read.rest : '';
  const asked: Asked | null =
    ask?.kind !== 'who' || state.kind !== 'ok'
      ? null
      : {
          title: ask.item.label,
          side: askSide,
          onSide: setAskSide,
          may: (m) => memberMay(m, ask.item, ask.action),
          roles: assignable.filter((r) => roleMay(r, ask.item, ask.action)).map((r) => ({ id: r.id, label: labelOfRole(r) })),
          // An activity of its own is blocked in its role; a need is made of rights.
          onChange:
            !canManage || ask.action
              ? undefined
              : (m, give) => {
                  const person = askSources.people.find((p) => p.memberId === m.memberId);
                  if (person !== undefined) setAskText(sentence(person, give ? [ask.item] : [], give ? [] : [ask.item], askSources.words));
                },
        };
  const memberById = (memberId: string) => (state.kind === 'ok' ? state.members.find((m) => m.memberId === memberId) : undefined);

  /** US-A24.32: the eye on a role, for whoever manages access, while the company has it on and no view is open already. */
  const viewAs = canManage && previewAsRole === 'on' && currentRoleView() === null ? (roleId: string) => startRoleView(workspaceId, roleId) : undefined;

  const membersPanel = state.kind === 'ok' && (
    <MembersPanel
      listed={tab !== 'roles'}
      members={state.members}
      roles={state.roles}
      assignable={assignable}
      canManage={canManage}
      localMode={localMode}
      unclaimed={caps.whoami !== null && !caps.whoami.provisioned}
      busy={busy}
      inviteEmail={inviteEmail}
      inviteRole={inviteRole}
      inviteKind={inviteKind}
      inviteEmailId={inviteEmailId}
      inviteRoleId={inviteRoleId}
      onInviteEmail={setInviteEmail}
      onInviteRole={setInviteRole}
      onInviteKind={setInviteKind}
      onInvite={() => void invite()}
      onSetRole={(memberId, role) => {
        const member = memberById(memberId);
        const target = assignable.find((r) => r.id === role);
        if (member === undefined || target === undefined) return;
        void act('set_role', { memberId, role }, `${personLabel(member, t)}: ${labelOfRole(target)}`, { action: 'set_role', input: { memberId, role: member.role } });
      }}
      onRevoke={(member) => setRevokeTarget(member)}
      inviteOpen={inviteOpen}
      inviteExpires={inviteExpires}
      onInviteExpires={setInviteExpires}
      table={state.table}
      openMember={openMember}
      onOpenMember={setOpenMember}
      onlyConflicts={onlyConflicts}
      onlyRole={onlyRole}
      onClearOnlyRole={() => setOnlyRole(null)}
      search={peopleSearch}
      asked={asked}
      onClearSearch={() => {
        setSearch('');
        setAskText('');
        setOnlyConflicts(false);
        setOnlyRole(null);
      }}
      showEmail={showEmail !== false}
      onShowEmail={(on) => void setShowEmail(on)}
      showLastActive={showLastActive !== false}
      onShowLastActive={(on) => void setShowLastActive(on)}
      bulkBar={bulkBar ?? 'head'}
      ticked={ticked}
      onTicked={setTicked}
      onBulk={(change, said) => void changeTicked(change, said)}
      selfMemberId={caps.whoami?.memberId ?? null}
      onSuspend={(memberId, suspended) => {
        const member = memberById(memberId);
        if (member === undefined) return;
        void act('set_member_suspended', { memberId, suspended }, `${personLabel(member, t)}: ${t(suspended ? 'members.status.suspended' : 'members.resumedWord')}`, {
          action: 'set_member_suspended',
          input: { memberId, suspended: !suspended },
        });
      }}
      onSetExpiry={(memberId, expiresOn) => {
        const member = memberById(memberId);
        if (member === undefined) return;
        void act(
          'set_member_expiry',
          { memberId, expiresOn },
          `${personLabel(member, t)}: ${expiresOn === null ? t('members.detail.unlimited') : t('members.status.until', { date: swissDay(expiresOn) })}`,
          { action: 'set_member_expiry', input: { memberId, expiresOn: member.expiresOn ?? null } },
        );
      }}
      onOpenRole={canManage ? showRole : undefined}
      onViewAs={viewAs}
      pairLabel={pairLabel}
    />
  );

  const comparing = tab === 'roles' && rolesView === 'compare';
  const rolesPanel = state.kind === 'ok' && canManage && (comparing ? (
    <RolesCompare
      roles={assignable}
      table={state.table}
      catalogue={state.catalogue}
      busy={busy}
      saveButton={roleSave === 'button'}
      chosen={Array.isArray(compared) ? compared : []}
      onChosen={(ids) => void setCompared(ids)}
      onlyDifferences={onlyDifferences === true}
      onlyConflicts={onlyConflicts}
      pairLabel={pairLabel}
      onAct={changeRole}
      onSave={saveRole}
      onOpenRole={showRole}
    />
  ) : (
    <RolesPanel
      listed={tab === 'roles' && !comparing}
      roles={state.roles}
      table={state.table}
      members={state.members}
      catalogue={state.catalogue}
      busy={busy}
      search={search}
      onClearSearch={() => {
        setSearch('');
        setOnlyConflicts(false);
      }}
      onlyConflicts={onlyConflicts}
      openRole={openRole}
      onOpenRole={(roleId) => {
        setOpenRole(roleId);
        if (roleId !== null && roleId !== freshRole) setFreshRole(null);
      }}
      freshRole={freshRole}
      saveButton={roleSave === 'button'}
      pairLabel={pairLabel}
      onAct={changeRole}
      onSave={saveRole}
      onPeople={showPeopleOf}
      onViewAs={viewAs}
      onCopy={(roleId) => {
        const role = assignable.find((r) => r.id === roleId);
        if (role !== undefined) void newRole({ fromRoleId: roleId }, labelOfRole(role));
      }}
      onArchive={(role) => {
        // Somebody still has it: the engine refuses, and the refusal leads to those people.
        if (role.memberCount > 0) void write('archive_role', { roleId: role.id, idempotencyKey: newIdempotencyKey() });
        else setArchiveTarget(role);
      }}
    />
  ));
  const rolesLook = tab === 'roles' && state.kind === 'ok' && (
    <span className="members-look">
      {comparing && (
        <Segmented
          label={t('members.compare.which')}
          value={onlyDifferences === true ? 'differences' : 'all'}
          onChange={(v) => void setOnlyDifferences(v === 'differences')}
          options={[
            { value: 'all', label: t(phone ? 'members.compare.allShort' : 'members.compare.all') },
            { value: 'differences', label: t(phone ? 'members.compare.differencesShort' : 'members.compare.differences') },
          ]}
        />
      )}
      <Segmented
        label={t('members.compare.look')}
        value={comparing ? 'compare' : 'list'}
        onChange={(v) => void setRolesView(v)}
        options={[
          { value: 'list', label: t('members.compare.list') },
          { value: 'compare', label: t('members.compare.compare') },
        ]}
      />
    </span>
  );

  const needPanel =
    ask?.kind === 'need' && state.kind === 'ok' ? (
      <AskNeed
        ask={ask}
        words={askSources.words}
        stamp={state}
        busy={busy}
        roleName={labelOf}
        newRoleName={(roleId) => copyName(labelOf(roleId), assignable.map(labelOfRole))}
        conflictsToday={state.members.find((m) => m.memberId === ask.person.memberId)?.conflicts ?? []}
        onOpenRole={showRole}
        onApply={(proposal, name) => applyNeed(ask, proposal, name)}
        pairLabel={pairLabel}
      />
    ) : null;

  // The tab strip is the shared Tabs primitive. The Roles tab is HIDDEN rather than disabled for an
  // actor without `manage_members` (see the module note), so it is only in the array when canManage.
  const tabs: TabItem[] = [
    { id: 'members', label: t('members.tab.members'), count: state.kind === 'ok' ? state.members.length : undefined, panel: needPanel ?? membersPanel },
    ...(canManage ? [{ id: 'roles', label: t('members.tab.roles'), count: assignable.length, panel: rolesPanel } as TabItem] : []),
  ];

  const inviteAction =
    tab === 'members' && canManage && state.kind === 'ok' ? (
      <button type="button" className="btn btn--secondary" aria-expanded={inviteOpen} onClick={() => {
          // The invite row stands over the people, so an answer to a need gives way to it.
          if (needPanel !== null) setAskText('');
          setInviteOpen((o) => needPanel !== null || !o);
        }}>
        {t('members.invite')}
      </button>
    ) : undefined;
  /** D281 V4: the roles that combine a separated pair (`access.sod_mode`); for somebody without the Rollen tab, the people. */
  const inConflict = (x: { conflicts?: readonly string[] }) => (x.conflicts ?? []).length > 0;
  const conflictCount = state.kind !== 'ok' ? 0 : canManage ? assignable.filter(inConflict).length : state.members.filter(inConflict).length;
  const conflictWord = canManage
    ? t(conflictCount === 1 ? 'members.roles.conflictChipOne' : 'members.roles.conflictChipMany', { count: conflictCount })
    : t(conflictCount === 1 ? 'members.conflictOne' : 'members.conflictMany', { count: conflictCount });
  const conflictChip =
    conflictCount > 0 ? (
      <button
        type="button"
        className="members-chip"
        aria-pressed={onlyConflicts}
        aria-label={conflictWord}
        onClick={() => {
          setTab(canManage ? 'roles' : 'members');
          setOnlyConflicts((o) => !o);
        }}
      >
        <StatusWarnGlyph size={16} />
        <span>{conflictWord}</span>
      </button>
    ) : undefined;

  const newRoleItems: OverflowMenuItem[] =
    state.kind !== 'ok'
      ? []
      : [
          ...state.templates.map((template) => {
            const label = t(`members.roles.template.${template.id}`);
            return { key: `template:${template.id}`, label, group: t('members.roles.fromTemplate'), onSelect: () => void newRole({ template: template.id }, label) };
          }),
          ...assignable
            .filter((r) => r.id !== 'owner')
            .map((r) => ({ key: r.id, label: labelOfRole(r), group: t('members.roles.fromRole'), onSelect: () => void newRole({ fromRoleId: r.id }, labelOfRole(r)) })),
        ];
  const newRoleAction =
    tab === 'roles' && canManage && state.kind === 'ok' ? (
      <OverflowMenu label={t('members.roles.new')} triggerClassName="btn btn--secondary" triggerLabel={t('members.roles.new')} disabled={busy} dense items={newRoleItems} />
    ) : undefined;

  const actions =
    state.kind === 'ok' ? (
      <>
        {!(askOn && tab === 'members') && !comparing && <HeadSearch key={tab} small value={search} onChange={setSearch} label={t(tab === 'roles' ? 'members.searchRoles' : 'members.searchPeople')} />}
        <PageViewMenu
          key={`view-${tab}`}
          keys={tab === 'roles' ? ['admin.role_save'] : ['admin.ask_field', ...(canManage ? ['admin.bulk_bar'] : []), 'admin.last_seen_format']}
          resetAlso={tab === 'roles' ? [] : ['admin.show_email', 'admin.show_last_active']}
          allHref={canManage ? '/settings/zugriff?focus=access.sod_mode' : undefined}
        />
        {newRoleAction ?? inviteAction}
      </>
    ) : undefined;

  // D187 (the owner's pick "Hinweise A"): the page's notices fold into one "N Hinweise" chip beside the
  // title. Each shows only while its condition holds (a notice that outlives its condition is furniture).
  const hints: Hint[] = [];
  if (caps.whoami !== null && !caps.whoami.provisioned) {
    hints.push({ key: 'unclaimed', title: t('members.hintTitle.unclaimed'), body: t('members.unclaimed') });
  }
  if (caps.whoami !== null && caps.whoami.provisioned && !caps.whoami.isMember) {
    hints.push({ key: 'notAMember', title: t('members.hintTitle.notAMember'), body: t('members.notAMember') });
  }
  /*
    THE COST OF D50, SAID OUT LOUD ON THE SCREEN THAT CAN FIX IT. Provisioning seats the MCP agent as an
    owner so that the first invite does not silently cut `till mcp` out of every write. The price is that
    whoever reaches the MCP socket holds everything until somebody narrows it. It shows only while the
    agent is still AT `owner`, and only to somebody who can act on it.
  */
  if (canManage && state.kind === 'ok' && state.members.some((m) => m.actorId === 'agent' && m.role === 'owner')) {
    hints.push({ key: 'agentIsOwner', title: t('members.hintTitle.agentIsOwner'), body: t('members.agentIsOwner') });
  }
  /*
    G23 US-G23.20 (D278.3, `access.profile_hint`): once a second person works in the book, point once to the Team
    profile. The engine says when it is due (`whoami.profileHint`); closing it stores this person's seen flag
    (`access.profile_hint_seen`, `prefs_set`), so it never returns for her. It applies nothing.
  */
  if (caps.whoami?.profileHint === true && !profileHintSeen) {
    hints.push({
      key: 'profileHint',
      title: t('members.hintTitle.profileHint'),
      body: t('members.profileHint.notice'),
      action: (
        <span className="members-hint-actions">
          <Link className="link-inline" to="/configuration?vorlage=team">
            {t('members.profileHint.preview')}
          </Link>
          <IconButton
            icon="close"
            small
            context={t('members.profileHint.close')}
            onClick={() => {
              void setProfileHintSeen(true).then(() => caps.refresh());
            }}
          />
        </span>
      ),
    });
  }
  /*
    M03 invite (N4b), S4.2: locally there is no second sign-in, so a minted token is redeemable by nobody.
    The notice links the Hosting journey; the invite row is disabled with the same sentence beside it.
  */
  if (canManage && localMode) {
    hints.push({
      key: 'goOnline',
      title: t('members.hintTitle.goOnline'),
      body: t('members.goOnline.notice'),
      action: (
        <Link className="link-inline" to="/operations">
          {t('members.goOnline.link')}
        </Link>
      ),
    });
  }

  return (
    <section className="members" aria-labelledby="members-title">
      <SurfaceHeader
        title={t('members.title')}
        titleId="members-title"
        help={<SurfaceHelp surface="Members" />}
        hints={hints}
        titleAside={
          askOn && tab === 'members' ? (
            <>
              {conflictChip}
              <AskField
                value={askText}
                onChange={(next) => {
                  setAskText(next);
                  setAskSide('may');
                }}
                lines={lines}
                answered={ask !== null}
                beside={besideLine}
              />
            </>
          ) : (
            conflictChip
          )
        }
        actions={actions}
      />

      {feedback !== null && (
        <ActionFeedback
          tone="success"
          message={feedback.text}
          onDismiss={() => setFeedback(null)}
          dismissLabel={t('members.dismiss')}
        >
          {/*
            THE TOKEN IS SHOWN BECAUSE NOTHING WAS SENT. There is no mail transport in the MIT
            core, so an invite that claimed to be "on its way" would be a delivery guarantee this
            product cannot make offline. The operator gets the token and delivers it themselves.
          */}
          {feedback.token !== undefined && (
            <InviteHandOver key={feedback.token} token={feedback.token} workspaceId={workspaceId} />
          )}
        </ActionFeedback>
      )}

      {/*
        J6.5 / F-11 (DESIGN.md "Forgiveness"): revoking is destructive and takes a deliberate act. The
        confirm names the person and states the consequence in the SAME sentence the Vorschlag card
        shows for `revoke_member` (D118 C4: one sentence, shared), then the danger action.
      */}
      <Modal
        open={revokeTarget !== null}
        role={ALERT_DIALOG}
        onClose={() => setRevokeTarget(null)}
        title={t('members.revokeConfirm.title')}
        closeLabel={t('members.dismiss')}
        describedById={revokeBodyId}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setRevokeTarget(null)}>
              {t('members.revokeConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={busy}
              onClick={() => {
                const target = revokeTarget;
                setRevokeTarget(null);
                if (target !== null) void act('revoke_member', { memberId: target.memberId }, `${personLabel(target, t)}: ${t('members.revoked')}`);
              }}
            >
              {t('members.revokeConfirm.confirm')}
            </button>
          </>
        }
      >
        <p id={revokeBodyId} className="members-revoke-body">
          {revokeTarget !== null && t('members.revokeConfirm.body', { name: personLabel(revokeTarget, t) })}
        </p>
        <p className="members-revoke-consequence">{revokeConsequence}</p>
      </Modal>

      <Modal
        open={archiveTarget !== null}
        role={ALERT_DIALOG}
        onClose={() => setArchiveTarget(null)}
        title={archiveTarget === null ? '' : t('members.roles.archiveTitle', { role: labelOfRole(archiveTarget) })}
        closeLabel={t('members.dismiss')}
        describedById={archiveBodyId}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setArchiveTarget(null)}>
              {t('members.revokeConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={busy}
              onClick={() => {
                const target = archiveTarget;
                setArchiveTarget(null);
                if (target !== null) {
                  setOpenRole(null);
                  void act('archive_role', { roleId: target.id, idempotencyKey: newIdempotencyKey() }, t('members.roles.archived', { role: labelOfRole(target) }));
                }
              }}
            >
              {t('members.roles.archive')}
            </button>
          </>
        }
      >
        <p id={archiveBodyId} className="members-revoke-consequence">
          {archiveConsequence}
        </p>
      </Modal>
      {state.kind === 'loading' && <Skeleton rows={4} height={40} />}

      {state.kind === 'error' &&
        (state.error.error === 'permission_denied' ? (
          <PermissionDenied body={t('members.error.permission_denied')} />
        ) : (
          <ErrorBanner error={state.error} context="read" onRetry={() => void load()} />
        ))}

      {state.kind === 'ok' && (
        <Tabs
          tabs={tabs}
          activeId={tab}
          onChange={(id) => {
            setTab(id as Tab);
            setSearch('');
            setOnlyConflicts(false);
            setOnlyRole(null);
          }}
          label={t('members.title')}
          end={rolesLook === false ? undefined : rolesLook}
        />
      )}

      {/* D166: the browsers that hold the Studio key. Install-wide, so it is not inside a tab. */}
      <StudioKeySection />
      {undo.toast}
    </section>
  );
}

/**
 * M03 invite (N4b), S4.1: the invite hand-over. TILL has no mail transport, so nothing was sent:
 * the confirmation renders the token AND the redemption link (the deep link that prefills the
 * not-a-member page's field, and never auto-redeems) with the shared CopyButton, and the feedback
 * sentence beside it says the owner delivers it. Keyed by token by the caller, so the control's
 * copied state resets per invite.
 */
function InviteHandOver({ token, workspaceId }: { token: string; workspaceId: string }) {
  const t = useT();
  // The link carries the WORKSPACE (S4.3). A memberless subject landing on a bare `/?invite=` link
  // never gets whoami resolved (the gate only consults it once a workspace is selected), so the
  // no-workspace shell rendered instead of the redemption, offering to FORK the books. The inviter
  // knows the id, so the deep link adopts the workspace first and lands on the not-a-member page
  // with the token prefilled; the bootstrap capture strips the token on any path.
  const link = `${window.location.origin}/w/${workspaceId}/?invite=${encodeURIComponent(token)}`;
  return (
    <>
      <p className="action-feedback__detail">
        {t('members.inviteToken')}: <code className="members-token">{token}</code>
      </p>
      <p className="action-feedback__detail">
        {t('members.inviteLink')}: <code className="members-token">{link}</code>{' '}
        <CopyButton value={link} label={t('members.copyLink')} />
      </p>
    </>
  );
}

/** The answer to «Wer darf …?» as the list of people shows it. */
interface Asked {
  title: string;
  side: 'may' | 'mayNot';
  onSide: (side: 'may' | 'mayNot') => void;
  may: (member: MemberDto) => boolean;
  /** The roles that hold it. */
  roles: readonly { id: string; label: string }[];
  /** «entziehen» and «geben» in a row: the need it makes; absent where nothing can be changed from here. */
  onChange: ((member: MemberDto, give: boolean) => void) | undefined;
}

/** Up to this many roles stand as links beside the question; the rest open from «n weitere». */
const ROLES_BESIDE = 2;

/**
 * The Personen panel, «Personen zuerst» (D278, D281): the invite row once Einladen is pressed, then the roster as the
 * shared DataTable with the D262 heads (Name, Rolle, Status, Zuletzt aktiv sort and filter in their heads). A row
 * opens below itself to show the member's access and what they may do (`MemberDetail`); the role picker and the
 * overflow (Zugriff entziehen) stay in the row.
 */
function MembersPanel({
  members,
  roles,
  assignable,
  canManage,
  localMode,
  unclaimed,
  busy,
  inviteEmail,
  inviteRole,
  inviteKind,
  inviteEmailId,
  inviteRoleId,
  onInviteEmail,
  onInviteRole,
  onInviteKind,
  onInvite,
  onSetRole,
  onRevoke,
  inviteOpen,
  inviteExpires,
  onInviteExpires,
  table,
  openMember,
  onOpenMember,
  onlyConflicts,
  onlyRole,
  onClearOnlyRole,
  search,
  asked,
  onClearSearch,
  listed,
  showEmail,
  onShowEmail,
  showLastActive,
  onShowLastActive,
  bulkBar,
  ticked,
  onTicked,
  onBulk,
  selfMemberId,
  onSuspend,
  onSetExpiry,
  onOpenRole,
  onViewAs,
  pairLabel,
}: {
  members: readonly MemberDto[];
  roles: readonly RoleDto[];
  assignable: readonly RoleDto[];
  canManage: boolean;
  localMode: boolean;
  /** Nobody has claimed the workspace yet: the first invite makes the inviter its owner. */
  unclaimed: boolean;
  busy: boolean;
  inviteEmail: string;
  inviteRole: string;
  inviteKind: MemberKind;
  inviteEmailId: string;
  inviteRoleId: string;
  onInviteEmail: (value: string) => void;
  onInviteRole: (value: string) => void;
  onInviteKind: (value: MemberKind) => void;
  onInvite: () => void;
  onSetRole: (memberId: string, role: string) => void;
  onRevoke: (member: MemberDto) => void;
  inviteOpen: boolean;
  inviteExpires: string | null;
  onInviteExpires: (value: string | null) => void;
  table: readonly AreaEntry[];
  openMember: string | null;
  onOpenMember: (memberId: string | null) => void;
  onlyConflicts: boolean;
  /** Only the people with this role («n Personen ›» on a role), or null. */
  onlyRole: string | null;
  onClearOnlyRole: () => void;
  search: string;
  /** «Wer darf …?»: the list answers it. */
  asked: Asked | null;
  onClearSearch: () => void;
  /** This tab is open: the gear offers its columns. */
  listed: boolean;
  showEmail: boolean;
  onShowEmail: (on: boolean) => void;
  showLastActive: boolean;
  onShowLastActive: (on: boolean) => void;
  /** `admin.bulk_bar`: the bar for ticked people in the head strip, at the foot, or no ticks at all. */
  bulkBar: string;
  ticked: ReadonlySet<string>;
  onTicked: (next: ReadonlySet<string>) => void;
  onBulk: (change: { role?: string; expiresOn?: string | null; suspended?: boolean }, said: (count: number) => string) => void;
  selfMemberId: string | null;
  onSuspend: (memberId: string, suspended: boolean) => void;
  onSetExpiry: (memberId: string, expiresOn: string | null) => void;
  onOpenRole: ((roleId: string) => void) | undefined;
  onViewAs: ((roleId: string) => void) | undefined;
  pairLabel: (pair: string) => string;
}) {
  const t = useT();
  const tStrict = useTStrict();
  const noticeId = useId();
  const narrow = usePhone();
  /** With little room the row keeps name, role and state; the open row has the address and the last sign. */
  const [measureWide, wide] = useHasRoom(1020);
  const [measureRoom, room] = useHasRoom(780);
  /** On a phone the tick boxes come on request: a line there is a name and a role. */
  const [selecting, setSelecting] = useState(false);
  const [seenFormat] = usePref<LastSeenFormat>('admin.last_seen_format');
  const now = useMemo(() => new Date(), [members]);
  const roleOf = (member: MemberDto) => roleLabel(roles.find((r) => r.id === member.role), tStrict, member.role);
  const seen = (member: MemberDto) => formatLastSeen(member.lastActiveAt, seenFormat === 'date' ? 'date' : 'relative', now, t);
  /** The row's state in words, blank for a plain active member (the mockup's quiet column). */
  const statusWord = (member: MemberDto): string => {
    if (member.status === 'active') return member.expiresOn ? t('members.status.until', { date: swissDay(member.expiresOn) }) : '';
    return t(`members.status.${member.status}`);
  };
  const emailShown = showEmail && !narrow && wide;
  // The answer to a question adds an act to the row: the last sign then moves into the open row, the addresses stay whole.
  const activeShown = showLastActive && (narrow || (room && asked === null));
  const headColumns: HeaderColumn<MemberDto>[] = [
    { key: 'person', label: t('members.column.person'), kind: 'text', value: (m) => personLabel(m, t) },
    ...(emailShown ? [{ key: 'email', label: t('members.emailLabel'), kind: 'text', value: (m) => m.email ?? '' } satisfies HeaderColumn<MemberDto>] : []),
    { key: 'role', label: t('members.column.role'), kind: 'text', value: (m) => roleOf(m) },
    { key: 'status', label: t('members.column.status'), kind: 'text', value: (m) => statusWord(m) },
    ...(activeShown ? [{ key: 'lastActive', label: t('members.column.lastActive'), kind: 'date', value: (m) => m.lastActiveAt ?? '' } satisfies HeaderColumn<MemberDto>] : []),
  ];
  const chosen = useColumnChoice({
    id: 'members',
    columns: [
      { key: 'person', label: t('members.column.person') },
      ...(wide ? [{ key: 'email', label: t('members.emailLabel') }] : []),
      { key: 'role', label: t('members.column.role') },
      { key: 'status', label: t('members.column.status') },
      ...(room && asked === null ? [{ key: 'lastActive', label: t('members.column.lastActive') }] : []),
    ],
    rowNames: ['person'],
    switches: { email: { on: showEmail, set: onShowEmail }, lastActive: { on: showLastActive, set: onShowLastActive } },
    off: narrow,
    listed,
  });
  const wanted = search.trim().toLowerCase();
  const found = members.filter(
    (m) =>
      (!onlyConflicts || (m.conflicts ?? []).length > 0) &&
      (onlyRole === null || m.role === onlyRole) &&
      (asked === null || asked.may(m) === (asked.side === 'may')) &&
      (wanted === '' || [personLabel(m, t), m.email ?? '', roleOf(m)].some((x) => x.toLowerCase().includes(wanted))),
  );
  // The order the head names is the order the rows have: who was here last stands first, who never was stands last.
  const visible = [...found].sort((a, b) =>
    activeShown ? (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '') : personLabel(a, t).localeCompare(personLabel(b, t)),
  );
  const head = useHeaderFilter(visible, chosen.of(headColumns), { id: 'members', clears: chosen.has, defaultSort: activeShown ? { key: 'lastActive', dir: 'desc' } : { key: 'person', dir: 'asc' } });

  const conflictMark = (member: MemberDto) =>
    (member.conflicts ?? []).length > 0 && (
      <span className="members-conflict-mark">
        {onOpenRole === undefined ? (
          <>
            <StatusWarnGlyph size={16} />
            <span className="members-conflict-mark__word">{t('members.roles.conflict')}</span>
          </>
        ) : (
          <button
            type="button"
            title={(member.conflicts ?? []).map(pairLabel).join(', ')}
            aria-label={t('members.conflictOpen', { name: personLabel(member, t), role: roleOf(member) })}
            onClick={(e) => {
              e.stopPropagation();
              onOpenRole(member.role);
            }}
          >
            <StatusWarnGlyph size={16} />
            <span className="members-conflict-mark__word">{t('members.roles.conflict')}</span>
          </button>
        )}
      </span>
    );
  const personCell = (member: MemberDto) => (
    <span className="members-person">
      <span className="members-person__name" title={member.email === null && member.actorId !== null ? t('members.boundTo', { actor: member.actorId }) : [personLabel(member, t), member.email].filter(Boolean).join(', ')}>
        {personLabel(member, t)}
      </span>
      {member.memberId === selfMemberId && <span className="members-self">{t('members.you')}</span>}
      {/* D123: an agent member is named IN WORDS, never signalled by a glyph or colour alone. */}
      {member.kind === 'agent' && <span className="members-kind-word">{t('members.rowKind.agent')}</span>}
      {conflictMark(member)}
    </span>
  );
  // K-22: a drawn glyph plus the word, never colour alone; a plain active member reads blank.
  const statusCell = (member: MemberDto) =>
    member.status === 'active' && !member.expiresOn ? null : (
      <Status
        kind={member.status === 'pending' ? 'pending' : member.status === 'active' ? 'neutral' : 'inactive'}
        label={statusWord(member)}
        // The circled minus takes a right away in the same list: paused has the sign of pausing.
        {...(member.status === 'suspended' ? { glyph: VOCABULARY.pause.glyph } : {})}
      />
    );
  /** On a phone the state is its sign beside the role; the word is the sign's name and stands in the open row. */
  const statusMark = (member: MemberDto) => {
    const word = statusWord(member);
    const Glyph = member.status === 'pending' ? StatusPendingGlyph : member.status === 'suspended' ? VOCABULARY.pause.glyph : CalendarGlyph;
    return word === '' ? null : <Glyph size={16} role="img" aria-label={word} aria-hidden={undefined} />;
  };
  const roleSelect = (member: MemberDto) => (
    <Select
      className="members-role-select"
      value={member.role}
      disabled={busy}
      ariaLabel={t('members.roleEdit', { name: personLabel(member, t) })}
      onChange={(val) => {
        if (val !== member.role) onSetRole(member.memberId, val);
      }}
      options={assignable.map((role) => ({ value: role.id, label: roleLabel(role, tStrict) }))}
    />
  );

  const columns: DataTableColumn<MemberDto>[] = narrow
    ? [
        // One cell, so the name gives way to this person's role only, never to the longest role of the list.
        {
          key: 'person',
          name: true,
          header: t('members.column.person'),
          fill: '16ch',
          render: (member) => (
            <span className="members-line">
              {personCell(member)}
              <span className="members-narrow">
                {statusMark(member)}
                <span className="members-narrow__word">{roleOf(member)}</span>
              </span>
            </span>
          ),
        },
      ]
    : [
        { key: 'person', name: true, header: t('members.column.person'), ...(emailShown ? {} : { fill: '14ch' }), render: personCell },
        ...(emailShown
          ? [
              {
                key: 'email',
                header: t('members.emailLabel'),
                fill: '12ch',
                render: (member) => (
                  <span className="members-dim" title={member.email ?? undefined}>
                    {/* An unnamed person's address is their name already. */}
                    {member.email === personLabel(member, t) ? '' : (member.email ?? '')}
                  </span>
                ),
              } satisfies DataTableColumn<MemberDto>,
            ]
          : []),
        {
          key: 'role',
          header: t('members.column.role'),
          render: (member) => (canManage ? roleSelect(member) : <span className="members-role-text">{roleOf(member)}</span>),
        },
        { key: 'status', header: t('members.column.status'), render: statusCell },
        ...(activeShown
          ? [
              {
                key: 'lastActive',
                header: t('members.column.lastActive'),
                render: (member) => <span className="members-dim members-since">{seen(member)}</span>,
              } satisfies DataTableColumn<MemberDto>,
            ]
          : []),
      ];

  if (asked?.onChange !== undefined) {
    const change = asked.onChange;
    columns.push({
      key: 'asked',
      header: t('members.ask.column.act'),
      headerHidden: true,
      align: 'end',
      render: (member) => {
        const name = personLabel(member, t);
        if (member.role === 'owner')
          return (
            <span className="members-pill--fixed">
              <LockGlyph size={14} aria-hidden="true" />
              <span className="members-ask__word">{t('members.ask.fixed')}</span>
            </span>
          );
        // Paused, ended or not yet here: a right would change nothing for this person today.
        if (asked.side === 'mayNot' && member.status !== 'active') return null;
        const give = asked.side === 'mayNot';
        const Glyph = give ? VOCABULARY.add.glyph : VOCABULARY.remove.glyph;
        return (
          <button type="button" className="members-ask__act" disabled={busy} aria-label={t(give ? 'members.ask.giveTo' : 'members.ask.takeFrom', { name, right: asked.title })} onClick={(e) => {
            e.stopPropagation();
            change(member, give);
          }}>
            <Glyph size={16} aria-hidden="true" />
            <span className="members-ask__word">{t(give ? 'members.ask.give' : 'members.ask.take')}</span>
          </button>
        );
      },
    });
  }

  // Only people the list still shows are ticked: a filter never leaves somebody chosen out of sight.
  const shownTicked = head.rows.filter((m) => ticked.has(m.memberId));
  const canTick = canManage && bulkBar !== 'off' && members.length > 1;
  const ticking = canTick && (!narrow || selecting);
  const setShownTicked = (rows: readonly MemberDto[]) => onTicked(new Set(rows.map((m) => m.memberId)));
  useEffect(() => {
    if (ticked.size !== shownTicked.length) setShownTicked(shownTicked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticked.size, shownTicked.length]);
  const commonRole = shownTicked.length > 0 && shownTicked.every((m) => m.role === shownTicked[0]?.role) ? (shownTicked[0]?.role ?? null) : null;
  const bar =
    ticking && shownTicked.length > 0 ? (
      <BulkBar
        count={shownTicked.length}
        roles={assignable.map((r) => ({ id: r.id, label: roleLabel(r, tStrict) }))}
        commonRole={commonRole}
        allPaused={shownTicked.every((m) => m.status === 'suspended')}
        anyDated={shownTicked.some((m) => m.expiresOn !== null && m.expiresOn !== undefined)}
        busy={busy}
        onRole={(roleId) => {
          const role = roleLabel(roles.find((r) => r.id === roleId), tStrict, roleId);
          onBulk({ role: roleId }, (count) => t(count === 1 ? 'members.bulk.saidRoleOne' : 'members.bulk.saidRole', { count, role }));
        }}
        onDate={(iso) =>
          onBulk({ expiresOn: iso }, (count) =>
            iso === null
              ? t(count === 1 ? 'members.bulk.saidUnlimitedOne' : 'members.bulk.saidUnlimited', { count })
              : t(count === 1 ? 'members.bulk.saidDateOne' : 'members.bulk.saidDate', { count, date: swissDay(iso) }),
          )
        }
        onPause={(suspended) =>
          onBulk({ suspended }, (count) =>
            t(suspended ? (count === 1 ? 'members.bulk.saidPausedOne' : 'members.bulk.saidPaused') : count === 1 ? 'members.bulk.saidResumedOne' : 'members.bulk.saidResumed', { count }),
          )
        }
        onClear={() => {
          onTicked(new Set());
          setSelecting(false);
        }}
      />
    ) : undefined;

  const list = (
    <DataTable
      columns={chosen.of(columns)}
      rows={head.rows}
      rowKey={(member) => member.memberId}
      headerFilter={head.view}
      tableId="members"
      headBar={bulkBar === 'foot' ? undefined : bar}
      selection={
        ticking
          ? {
              isSelected: (member) => ticked.has(member.memberId),
              onToggle: (member) => setShownTicked(ticked.has(member.memberId) ? shownTicked.filter((m) => m !== member) : [...shownTicked, member]),
              onToggleAll: (all) => setShownTicked(all ? head.rows : []),
              label: (member) => t('members.bulk.pick', { name: personLabel(member, t) }),
              allLabel: t('members.bulk.pickAll'),
            }
          : undefined
      }
      expand={{
        openKey: openMember,
        onOpenChange: onOpenMember,
        label: (member) => t('members.detail.open', { name: personLabel(member, t) }),
        render: (member) => (
          <MemberDetail
            member={member}
            roleName={roleOf(member)}
            name={personLabel(member, t)}
            role={roles.find((r) => r.id === member.role)}
            table={table}
            canManage={canManage}
            busy={busy}
            facts={[
              ...(narrow && canManage ? [{ key: 'role', label: t('members.column.role'), value: roleSelect(member) }] : []),
              ...(narrow && member.status !== 'active' ? [{ key: 'status', label: t('members.column.status'), value: statusWord(member) }] : []),
              ...(!emailShown && member.email !== null ? [{ key: 'email', label: t('members.emailLabel'), value: member.email }] : []),
              ...((narrow || !activeShown) && seen(member) !== '' ? [{ key: 'lastActive', label: t('members.column.lastActive'), value: seen(member) }] : []),
            ]}
            onSuspend={(suspended) => onSuspend(member.memberId, suspended)}
            onSetExpiry={(expiresOn) => onSetExpiry(member.memberId, expiresOn)}
            onRevoke={() => onRevoke(member)}
            onOpenRole={onOpenRole}
            onViewAs={onViewAs}
            pairLabel={pairLabel}
          />
        ),
      }}
      caption={t('members.list.aria')}
      emptyState={
        asked !== null && !onlyConflicts && onlyRole === null ? (
          <EmptyState title={t(asked.side === 'may' ? 'members.ask.nobody' : 'members.ask.everybody')} hint="" />
        ) : members.length > 0 ? (
          <EmptyState title={t('members.none')} hint="" action={{ label: t('members.clearSearch'), onClick: onClearSearch }} />
        ) : (
          // In local mode the invite-CTA hint would contradict the go-online notice (no second person can sign in here).
          <EmptyState title={t('members.empty')} hint={t(localMode ? 'members.emptyHintLocal' : 'members.emptyHint')} />
        )
      }
    />
  );

  return (
    <>
      {/*
        D187 (the owner's pick "Hinzufügen A"), placed by «Personen zuerst»: the invite is ONE row above the table, shown
        once Einladen in the head is pressed. M03 S4.2 (friction ledger F-11): in LOCAL mode the row is DISABLED with
        the go-online sentence as its stated reason, because a token minted here is redeemable by nobody.
      */}
      {canManage && inviteOpen && (
        <form
          className="members-invite"
          onSubmit={(e) => {
            e.preventDefault();
            onInvite();
          }}
        >
          <fieldset className="members-invite-fields form-line" disabled={localMode} aria-describedby={localMode ? noticeId : undefined}>
            <input
              id={inviteEmailId}
              className="field members-invite-email"
              type="email"
              required
              aria-label={t('members.emailLabel')}
              value={inviteEmail}
              placeholder={t('members.emailPlaceholder')}
              onChange={(e) => onInviteEmail(e.target.value)}
            />
            <Select
              id={inviteRoleId}
              className="members-invite-role"
              value={inviteRole}
              onChange={(val) => onInviteRole(val)}
              options={assignable.map((role) => ({ value: role.id, label: roleLabel(role, tStrict) }))}
              ariaLabel={t('members.roleLabel')}
            />
            {/* D123 / M03 V5: the kind, declared by the inviter (Person or Agent). One click each. */}
            <Segmented
              label={t('members.kindLabel')}
              value={inviteKind}
              onChange={(kind) => onInviteKind(kind)}
              options={(['human', 'agent'] as const).map((kind) => ({ value: kind, label: t(`members.kind.${kind}`) }))}
            />
            {/* D278 V1: an optional last day; empty is unlimited, today's behaviour. */}
            <DateField draft value={inviteExpires} ariaLabel={t('members.detail.validUntil')} placeholder={t('members.detail.validUntil')} className="members-date" onChange={onInviteExpires} />
            {/* K-08: inviting is not a money write, so it is never the accent. */}
            <button type="submit" className="btn btn--secondary" disabled={busy || inviteEmail === ''}>
              {t('members.inviteSend')}
            </button>
          </fieldset>
          {(() => {
            const info = localMode ? t('members.goOnline.notice') : unclaimed ? t('members.unclaimed') : null;
            return info === null ? inviteKind === 'agent' ? <PageExplain of="agentSeat" size="normal" /> : null : (
              <>
                <IconButton icon="info" context={info} />
                {localMode && (
                  <span id={noticeId} className="visually-hidden">
                    {info}
                  </span>
                )}
              </>
            );
          })()}
        </form>
      )}

      <div className="members-list" ref={(el) => {
        measureWide(el);
        measureRoom(el);
      }} data-room={!room ? 'little' : wide ? undefined : 'some'}>
      {onlyRole !== null && (
        <button type="button" className="members-only" onClick={onClearOnlyRole}>
          {t('members.onlyRole', { role: roleLabel(roles.find((r) => r.id === onlyRole), tStrict, onlyRole) })}
          <CrossGlyph size={14} aria-hidden="true" />
          <span className="visually-hidden">{t('members.clearFilter')}</span>
        </button>
      )}
      <span className="members-phone-head">
        <HeaderFilterButton view={head.view} />
        {narrow && canTick && !selecting && (
          <IconButton icon="done" small name={t('members.bulk.start')} context="" onClick={() => setSelecting(true)} />
        )}
      </span>
      {asked === null ? (
        list
      ) : (
        <section className="members-answer" aria-label={asked.title}>
          <div className="members-answer__head">
            <h2>{asked.title}</h2>
            <Segmented
              label={t('members.ask.side')}
              value={asked.side}
              onChange={asked.onSide}
              options={(['may', 'mayNot'] as const).map((side) => ({ value: side, label: t(`members.ask.${side}`), count: members.filter((m) => asked.may(m) === (side === 'may')).length }))}
            />
            <span className="members-answer__roles">
              <span className="members-dim">{asked.roles.length === 0 ? t('members.ask.inNoRole') : t(asked.roles.length === 1 ? 'members.ask.inRoleOne' : 'members.ask.inRoleMany', { count: asked.roles.length })}</span>
              {onOpenRole !== undefined &&
                asked.roles.slice(0, asked.roles.length === ROLES_BESIDE + 1 ? ROLES_BESIDE + 1 : ROLES_BESIDE).map((role) => (
                  <button key={role.id} type="button" className="members-rolelink" onClick={() => onOpenRole(role.id)}>
                    {role.label}
                    <ChevronRightGlyph size={14} aria-hidden="true" />
                  </button>
                ))}
              {onOpenRole !== undefined && asked.roles.length > ROLES_BESIDE + 1 && (
                <OverflowMenu
                  label={t('members.ask.rolesMore', { count: asked.roles.length - ROLES_BESIDE })}
                  triggerLabel={t('members.ask.rolesMore', { count: asked.roles.length - ROLES_BESIDE })}
                  triggerClassName="members-rolelink"
                  dense
                  items={asked.roles.slice(ROLES_BESIDE).map((role) => ({ key: role.id, label: role.label, onSelect: () => onOpenRole(role.id) }))}
                />
              )}
            </span>
          </div>
          {list}
        </section>
      )}
      {bulkBar === 'foot' && bar !== undefined && <div className="members-bulk-foot">{bar}</div>}
      </div>
    </>
  );
}

export default Members;
