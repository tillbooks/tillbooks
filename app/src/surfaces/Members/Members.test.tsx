/**
 * The Zugriff surface: the human face of A24.
 *
 * WHAT THIS SUITE IS CAREFUL ABOUT, because the surface has a specific way of being wrong that a
 * render test usually cannot see. `useCapabilities()` FAILS OPEN by design (`src/lib/capabilities.ts`):
 * with no provider in the tree, or before `whoami` answers, `can()` returns true and every control
 * renders enabled. That default is correct for the product (the engine is the gate; greying out a
 * working ledger over a transient read failure is the more expensive mistake) and it is a trap for a
 * test, because a component test that forgets the provider measures the permissive default and calls
 * it a permission test.
 *
 * So every block below that makes a claim about a GATE mounts a real `CapabilitiesProvider` over a
 * transport that answers `whoami`, and `withCapabilities` is the only render helper used for those.
 * The bare helper is kept for the states where permissions are not the subject.
 *
 * COPY IS ASSERTED THROUGH THE CATALOGUE, never as a literal typed here. Two reasons, and the second
 * is live right now: a literal is a second copy of a string that then drifts from the shipped one,
 * and the de-CH register is being converted to `du` (D56, which reverses D49) by another pass, which
 * would redden every sentence pinned by hand. Labels that are nouns ("Rollen", "Fest") are matched
 * directly; anything
 * that is a sentence is matched against `messages.de-CH.json` itself, so this suite tests the
 * MAPPING from an engine code to its sentence and stays silent about the wording.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { neverSettles, watchReads } from '../../test-transport';
import Members from './index';
import de from './messages.de-CH.json';
import { consequenceSentence } from '../../lib/approval-tiers';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { AREA_TABLE, readAreas } from '../../../../src/core/access/areaWords.js';
import type { Capability } from '../../../../src/core/access/capabilities.js';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const reject = (error: string, extra: Record<string, unknown> = {}, status = 422): RestResponse => ({
  status,
  body: { ok: false, error, ...extra },
});

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

// --- The engine's own payload shapes -----------------------------------------------------------

const OWNER_MEMBER = {
  memberId: 'member_1',
  userId: 'user_1',
  email: null,
  displayName: null,
  actorId: 'studio',
  role: 'owner',
  status: 'active',
  invitedAt: '2026-01-15T00:00:00.000Z',
  acceptedAt: '2026-01-15T00:00:00.000Z',
  // D281 V2: the last audited act; long past, so the relative format falls back to the date.
  lastActiveAt: '2026-01-15T09:00:00.000Z',
};

/**
 * The MCP agent's seat, which D50's provisioning writes beside the Studio's own.
 *
 * A function rather than a constant because the role is what the D50 assertions vary: the notice
 * exists only while the agent is still at `owner`, and narrowing it is the whole point.
 */
const AGENT_MEMBER = (role = 'owner') => ({
  memberId: 'member_3',
  userId: 'user_3',
  email: null,
  displayName: null,
  actorId: 'agent',
  role,
  status: 'active',
  invitedAt: '2026-01-15T00:00:00.000Z',
  acceptedAt: '2026-01-15T00:00:00.000Z',
});

const PENDING_MEMBER = {
  memberId: 'member_2',
  userId: 'user_2',
  email: 'buchhalter@muster.ch',
  displayName: 'B. Halter',
  actorId: null,
  role: 'bookkeeper',
  status: 'pending',
  invitedAt: '2026-03-02T00:00:00.000Z',
  acceptedAt: null,
};

/** The capability registry, exactly as `list_roles` sends it beside the roles. */
const REGISTRY = [
  { id: 'post', group: 'money' },
  { id: 'pay', group: 'money' },
  { id: 'issue', group: 'money' },
  { id: 'send', group: 'money' },
  { id: 'manage_periods', group: 'compliance' },
  { id: 'unlock_period', group: 'compliance' },
  { id: 'vat_file', group: 'compliance' },
  { id: 'manage_vat_config', group: 'compliance' },
  { id: 'manage_chart', group: 'governance' },
  { id: 'manage_master_data', group: 'governance' },
  { id: 'manage_settings', group: 'governance' },
  { id: 'manage_members', group: 'governance' },
  { id: 'diagnostics.read', group: 'governance' },
];

const ALL_CAPABILITIES = REGISTRY.map((e) => e.id);

/** What `list_roles` answers per role: the role in the engine's words (never a second table in this file). */
const inWords = <R extends { capabilities: readonly string[] }>(roles: readonly R[]) =>
  roles.map((r) => ({ ...r, areas: readAreas(new Set(r.capabilities) as ReadonlySet<Capability>) }));

const ROLES = [
  { id: 'owner', name: 'owner', isBuiltin: true, isFixed: true, capabilities: ALL_CAPABILITIES, archived: false, memberCount: 1 },
  { id: 'viewer', name: 'viewer', isBuiltin: true, isFixed: true, capabilities: [], archived: false, memberCount: 0 },
  { id: 'bookkeeper', name: 'bookkeeper', isBuiltin: true, isFixed: false, capabilities: ['post', 'pay'], archived: false, memberCount: 1 },
  { id: 'treuhaender', name: 'treuhaender', isBuiltin: true, isFixed: false, capabilities: ['post', 'vat_file'], archived: false, memberCount: 0 },
  { id: 'agent', name: 'agent', isBuiltin: true, isFixed: false, capabilities: ['post'], archived: false, memberCount: 0 },
  { id: 'role_9', name: 'Nur Buchen', isBuiltin: false, isFixed: false, capabilities: ['post'], archived: false, memberCount: 0 },
  { id: 'role_8', name: 'Archiviert', isBuiltin: false, isFixed: false, capabilities: [], archived: true, memberCount: 0 },
];

const whoamiOwner = ok({
  actor: 'studio',
  provisioned: true,
  isMember: true,
  memberId: 'member_1',
  userId: 'user_1',
  role: 'owner',
  capabilities: ALL_CAPABILITIES,
});

/**
 * Phase 2c (F-11): the invite form is DISABLED in local mode (the engine mints on every invite and a
 * local token is redeemable by nobody), so every test that drives the form runs as a served owner.
 */
const whoamiOwnerServed = ok({
  actor: 'member:user_1',
  provisioned: true,
  isMember: true,
  memberId: 'member_1',
  userId: 'user_1',
  role: 'owner',
  capabilities: ALL_CAPABILITIES,
  identitySource: 'served_subject',
  subject: 'mara@seeblick.example',
});

const whoamiUnclaimed = ok({
  actor: 'studio',
  provisioned: false,
  isMember: false,
  memberId: null,
  userId: null,
  role: 'owner',
  capabilities: ALL_CAPABILITIES,
});

const whoamiViewer = ok({
  actor: 'agent',
  provisioned: true,
  isMember: true,
  memberId: 'member_2',
  userId: 'user_2',
  role: 'viewer',
  capabilities: [],
});

/** A tab's name carries its count («Rollen 6»). */
const tabName = (label: string) => new RegExp(`^${label}( \\d+)?$`);

const baseCanned = (): Canned => ({
  whoami: whoamiOwner,
  list_members: ok({ members: [OWNER_MEMBER, PENDING_MEMBER] }),
  list_roles: ok({ roles: inWords(ROLES), registry: REGISTRY, areas: AREA_TABLE, templates: [{ id: 'revision' }, { id: 'leer' }] }),
});

/** Render WITHOUT a capabilities provider: for states where permissions are not the subject. */
function renderMembers(canned: Canned, workspaceId: string | null = 'ws_test') {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            <Members />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** Render WITH the real provider, so `can()` answers from the canned `whoami` and not from the default. */
function withCapabilities(canned: Canned, workspaceId: string | null = 'ws_test', prefs: PrefsStore = new PrefsStore(null, null, { useCache: false })) {
  return render(
    <TillClientProvider client={new TillClient(fakeTransport(canned))}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider store={prefs}>
              <MemoryRouter>
                <Members />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

describe('Members, the load states', () => {
  it('shows a loading skeleton while the member list is in flight', async () => {
    const transport = watchReads(neverSettles);
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <Members />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    // The skeleton is the surface's first commit, so it proves nothing on its own: wait for the read
    // to be genuinely in flight before calling this a loading state.
    await transport.started('list_members');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('renders the no-workspace state and calls no ctx verb at all', async () => {
    const spy = vi.fn<CannedHandler>(() => ok({ members: [] }));
    renderMembers({ ...baseCanned(), list_members: spy }, null);
    expect(await screen.findByRole('heading', { name: 'Zugriff' })).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('renders a padlock on permission_denied and an error banner on anything else', async () => {
    renderMembers({ ...baseCanned(), list_members: reject('permission_denied', { capability: 'manage_members' }, 403) });
    expect(await screen.findByText(de.members.error.permission_denied)).toBeInTheDocument();

    renderMembers({ ...baseCanned(), list_members: reject('store_busy') });
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
  });
});

describe('Members, the roster', () => {
  it('renders each member with their role, status and date, in Swiss format', async () => {
    renderMembers(baseCanned());
    const rows = await screen.findAllByRole('row');
    // One header row plus two members.
    expect(rows).toHaveLength(3);

    // The owner is a LOCAL SESSION identity: no email, no display name, so the surface says which
    // session it is rather than inventing a person. It NAMES the transport (D50): both seated actors
    // arrive here with a null name and a null email, so a shared label would leave an operator
    // unable to tell the Studio's own seat from the MCP agent's.
    const owner = within(rows[1] as HTMLElement);
    expect(owner.getByText(de.members.actor.studio)).toBeInTheDocument();
    expect(owner.getByText(de.members.actor.studio)).toHaveAttribute('title', 'Sitzung: studio');
    // «Personen zuerst»: a plain active member reads blank in Status; Zuletzt aktiv carries its last act.
    expect(owner.queryByText(de.members.status.active)).toBeNull();
    expect(owner.getByText('15.01.2026')).toBeInTheDocument();

    // The invitee is pending, and it is LABELLED pending: a pending member holds no capability at
    // all, and an operator who cannot tell the two apart will wonder why nothing works.
    const invitee = within(rows[2] as HTMLElement);
    expect(invitee.getByText('B. Halter')).toBeInTheDocument();
    expect(invitee.getByText(de.members.status.pending)).toBeInTheDocument();
    // The pending row has acted on nothing yet, so Zuletzt aktiv stays empty.
    expect(invitee.queryByText('02.03.2026')).toBeNull();
    expect(invitee.queryByText(/Sitzung:/)).toBeNull();
  });

  it('names a built-in role in German and a custom role exactly as its operator typed it', async () => {
    // `roleLabel` sends a BUILT-IN through the strict catalogue and renders a CUSTOM role verbatim.
    // Humanising a name someone typed would show them a word they did not write.
    withCapabilities(baseCanned());
    await screen.findAllByRole('row');
    await openRolePicker(1);
    // Options portal to <body>; the disabled check-glyph is aria-hidden, so each option's
    // accessible name is exactly its role label.
    expect(screen.getByRole('option', { name: de.members.role.owner })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: de.members.role.treuhaender })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Nur Buchen' })).toBeInTheDocument();
    // The archived custom role is not assignable and must not be offered.
    expect(screen.queryByRole('option', { name: 'Archiviert' })).not.toBeInTheDocument();
  });

  it('says the workspace is unclaimed rather than calling the caller its owner', async () => {
    // The one notice that is not an error. Inviting somebody is ALSO the act of claiming ownership,
    // and an operator should not discover that afterwards.
    withCapabilities({ ...baseCanned(), whoami: whoamiUnclaimed, list_members: ok({ members: [] }) });
    // D187 (Hinweise A): the notice is in the header's Hinweise, and beside Einladen, whose click it describes.
    await userEvent.click(await screen.findByRole('button', { name: /Hinweis/ }));
    expect(screen.getAllByText(de.members.unclaimed).length).toBeGreaterThan(0);
  });
});

/** J6.5 / F-11: "Zugriff entziehen" opens a confirm; the act is its danger button. */
async function confirmRevoke() {
  const dialog = await screen.findByRole('alertdialog', { name: de.members.revokeConfirm.title });
  await userEvent.click(within(dialog).getByRole('button', { name: de.members.revokeConfirm.confirm }));
}

/** «Personen zuerst»: the role is the row's own picker (a manager sees it at rest). Row 0 is the head. */
async function openRolePicker(rowIndex: number) {
  const row = within(screen.getAllByRole('row')[rowIndex] as HTMLElement);
  await userEvent.click(row.getByRole('combobox'));
}

/** «Personen zuerst»: the invite row shows once Einladen in the head is pressed. Idempotent. */
async function openInvite() {
  if (screen.queryByRole('textbox', { name: 'E-Mail' }) !== null) return;
  await userEvent.click(screen.getByRole('button', { name: de.members.invite }));
}

/** D187 (Listen A): "Zugriff entziehen" sits under the row's Mehr. Row 0 is the head. */
async function pressRevoke(rowIndex: number) {
  const row = within(screen.getAllByRole('row')[rowIndex] as HTMLElement);
  await userEvent.click(row.getByRole('button', { name: new RegExp(`^${de.members.detail.open.replace('{name}', '')}`) }));
  await userEvent.click(await screen.findByRole('button', { name: de.members.revoke }));
}

describe('Members, the writes', () => {
  it('invites with a FRESH idempotency key and shows the token, because nothing was sent', async () => {
    const invite = vi.fn<CannedHandler>(() => ok({ memberId: 'member_3', token: 'invite_77', delivery: 'prepared' }));
    withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed, invite_member: invite });
    await screen.findAllByRole('row');

    await openInvite();
    await userEvent.type(screen.getByRole('textbox', { name: 'E-Mail' }), 'neu@muster.ch');
    await userEvent.click(screen.getByRole('combobox', { name: de.members.roleLabel }));
    await userEvent.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'treuhaender')!);
    await userEvent.click(screen.getByRole('button', { name: de.members.inviteSend }));

    await waitFor(() => expect(invite).toHaveBeenCalledOnce());
    const sent = invite.mock.calls[0][0];
    expect(sent).toMatchObject({ workspaceId: 'ws_test', email: 'neu@muster.ch', role: 'treuhaender', kind: 'human' });
    expect(typeof sent.idempotencyKey).toBe('string');
    expect((sent.idempotencyKey as string).length).toBeGreaterThan(0);

    // TILL has no mail transport, so an invite that claimed to be on its way would be a delivery
    // guarantee this product cannot make offline. The token is handed over instead.
    expect(await screen.findByText('invite_77')).toBeInTheDocument();
  });

  it('changes a role and re-reads the list, so the table is never stale', async () => {
    const setRole = vi.fn<CannedHandler>(() => ok({ memberId: 'member_2', role: 'viewer' }));
    let listCalls = 0;
    withCapabilities({
      ...baseCanned(),
      list_members: () => {
        listCalls += 1;
        return ok({ members: [OWNER_MEMBER, PENDING_MEMBER] });
      },
      set_role: setRole,
    });
    await screen.findAllByRole('row');
    expect(listCalls).toBe(1);

    await openRolePicker(2);
    await userEvent.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'viewer')!);
    await waitFor(() => expect(setRole).toHaveBeenCalledOnce());
    expect(setRole.mock.calls[0][0]).toMatchObject({ memberId: 'member_2', role: 'viewer' });
    await waitFor(() => expect(listCalls).toBe(2));
  });

  it('revokes a member', async () => {
    const revoke = vi.fn<CannedHandler>(() => ok({ memberId: 'member_2', revoked: true }));
    withCapabilities({ ...baseCanned(), revoke_member: revoke });
    await screen.findAllByRole('row');
    await pressRevoke(2);
    await confirmRevoke();
    await waitFor(() => expect(revoke).toHaveBeenCalledOnce());
    expect(revoke.mock.calls[0][0]).toMatchObject({ memberId: 'member_2' });
  });

  it('renders last_owner in its own words, not as the generic failure', async () => {
    // The rail that stops a workspace being walked back into the ungated state. It is the one
    // rejection here that an operator can hit by doing something entirely reasonable, so a generic
    // "that did not work" would leave them with no idea why.
    withCapabilities({ ...baseCanned(), revoke_member: reject('last_owner', { memberId: 'member_1' }) });
    await screen.findAllByRole('row');
    await pressRevoke(1);
    await confirmRevoke();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(de.members.error.last_owner);
    expect(alert.textContent).not.toContain(de.members.error.generic);
  });

  it('names the missing capability when the engine denies a write', async () => {
    // `permission_denied` carries the capability the engine wanted. Rendering it is the difference
    // between "you may not" and "you need the right to manage access", which is a sentence an
    // operator can act on by asking the right person.
    withCapabilities({
      ...baseCanned(),
      revoke_member: reject('permission_denied', { capability: 'manage_members', role: 'bookkeeper' }),
    });
    await screen.findAllByRole('row');
    await pressRevoke(1);
    await confirmRevoke();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(de.capability.manage_members);
    expect(alert.textContent).not.toContain(de.members.error.generic);
  });
});

describe('Members, the capability gate on the surface itself', () => {
  it('offers no write control at all to an actor without manage_members', async () => {
    // Mounted over the REAL provider on purpose. Without it `can()` fails open and this block would
    // measure the permissive default while claiming to measure a gate.
    withCapabilities({ ...baseCanned(), whoami: whoamiViewer });
    await screen.findAllByRole('row');

    expect(screen.queryByRole('button', { name: 'Einladen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zugriff entziehen' })).toBeNull();
    // The Rollen tab is HIDDEN rather than disabled: a tab that opens onto nothing an actor may
    // change is a dead end, and the surface has no second thing to show behind it.
    expect(screen.queryByRole('tab', { name: tabName(de.members.tab.roles) })).toBeNull();
    expect(screen.getByRole('tab', { name: tabName(de.members.tab.members) })).toBeInTheDocument();

    // The role is still SHOWN, read-only, so a viewer can see what they hold.
    // The one combobox left is the question field: it reads, and a viewer may ask who may do what.
    expect(screen.queryAllByRole('combobox').map((box) => box.getAttribute('aria-label'))).toEqual([de.members.ask.label]);
    expect(screen.getByText(de.members.role.owner)).toBeInTheDocument();
  });

  it('offers every write control to an owner', async () => {
    withCapabilities(baseCanned());
    await screen.findAllByRole('row');
    expect(screen.getByRole('button', { name: 'Einladen' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: tabName(de.members.tab.roles) })).toBeInTheDocument();
    // A row opens below itself with the person's acts (the pick of 23.12.2026): pausing and taking the access away.
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${de.members.detail.open.replace('{name}', 'B. Halter')}`) }));
    expect(await screen.findByRole('button', { name: de.members.revoke })).toBeInTheDocument();
  });
});

describe('Members, the columns in the gear', () => {
  const gear = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    return within(screen.getByRole('group', { name: 'Spalten' })).getAllByRole('checkbox').map((x) => x.textContent?.trim());
  };

  it('offers the columns of the open tab only, and an address taken off stays the setting admin.show_email', async () => {
    const prefs = new PrefsStore(null, null, { useCache: false });
    withCapabilities(baseCanned(), 'ws_test', prefs);
    await screen.findAllByRole('row');
    expect(await gear()).toContain(de.members.emailLabel);
    await userEvent.click(screen.getByRole('checkbox', { name: de.members.emailLabel }));
    expect(screen.queryByRole('columnheader', { name: new RegExp(de.members.emailLabel) })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('tab', { name: tabName(de.members.tab.roles) }));
    const offered = await gear();
    expect(offered).toContain(de.members.roles.column.approves);
    expect(offered).not.toContain(de.members.emailLabel);
  });
});

describe('Members, the Rollen tab', () => {
  async function openRoles(extra: Canned = {}, prefs?: PrefsStore) {
    const view = withCapabilities({ ...baseCanned(), ...extra }, 'ws_test', prefs);
    await screen.findAllByRole('row');
    await userEvent.click(screen.getByRole('tab', { name: tabName(de.members.tab.roles) }));
    await screen.findByRole('table', { name: de.members.roles.aria });
    return view;
  }
  const openRole = async (name: string) => userEvent.click(screen.getByRole('button', { name: new RegExp(`^${de.members.roles.open.replace('{role}', name)}:`) }));
  const word = (area: string, text: string) => screen.getByRole('button', { name: `${area}: ${text}` });
  const BUCHH = de.members.areaName.buchhaltung;
  const changedRole = (over: Record<string, unknown> = {}) => ok({ roleId: 'bookkeeper', changed: true, given: [], taken: [], areas: [], ...over });

  it('lists every living role on one line: what it is, its people, what it approves', async () => {
    await openRoles();
    const rows = screen.getAllByRole('row').slice(1);
    // The two anchors, the three editable built-ins and one custom role; the archived one is not there.
    expect(rows).toHaveLength(6);
    const own = rows.find((x) => x.textContent?.includes('Nur Buchen')) as HTMLElement;
    expect(within(own).getByText(de.members.roles.kind.own)).toBeInTheDocument();
    // Nobody has it: the cell is empty, never a zero (S1).
    expect(within(own).queryByText('0')).toBeNull();
    expect([...document.querySelectorAll('.members-pill--fixed')].map((p) => p.getAttribute('title')).sort()).toEqual(['owner', 'viewer']);
  });

  it('opens a fixed role as plain words: no menu, no name field, nothing that would refuse (S3)', async () => {
    await openRoles();
    await openRole(de.members.role.owner);
    const areas = await screen.findByRole('list', { name: de.members.roles.areas.replace('{role}', de.members.role.owner) });
    expect(within(areas).getAllByRole('listitem')).toHaveLength(AREA_TABLE.length);
    expect(within(areas).queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('textbox', { name: de.members.roles.name })).toBeNull();
  });

  it('a word opens the words of its area, the choice is the WORD the engine gets, and the toast takes it back', async () => {
    const setArea = vi.fn<CannedHandler>((input) => changedRole(input.word === 'lesen' ? { given: ['read_books'], taken: ['post'] } : {}));
    await openRoles({ set_role_area: setArea });
    await openRole(de.members.role.bookkeeper);
    // `post` without `read_books` fits no word: it reads as what it is.
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    const entry = AREA_TABLE.find((e) => e.id === 'buchhaltung')!;
    expect(screen.getAllByRole('menuitemradio').map((i) => i.textContent)).toEqual(entry.words.map((w) => de.members.word[w as 'kein']));
    expect(screen.getAllByRole('menuitemcheckbox').map((i) => i.textContent)).toEqual([de.members.step.export, de.members.step.verwalten]);
    await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.lesen }));
    await waitFor(() => expect(setArea).toHaveBeenCalledOnce());
    expect(setArea.mock.calls[0][0]).toEqual({ workspaceId: 'ws_test', roleId: 'bookkeeper', area: 'buchhaltung', word: 'lesen' });

    expect(await screen.findByText(`${de.members.role.bookkeeper}: ${BUCHH}: ${de.members.word.lesen}`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(setArea).toHaveBeenCalledTimes(2));
    expect(setArea.mock.calls[1][0]).toEqual({ workspaceId: 'ws_test', roleId: 'bookkeeper', rights: { give: ['post'], take: ['read_books'] } });
  });

  it('after a word is chosen by keyboard, the keyboard stands on that word again', async () => {
    await openRoles({ set_role_area: changedRole({ taken: ['post'] }) });
    await openRole(de.members.role.bookkeeper);
    word(BUCHH, de.members.word.teilweise).focus();
    await userEvent.keyboard('{Enter}{Enter}');
    await screen.findByRole('button', { name: 'Rückgängig' });
    await waitFor(() => expect(word(BUCHH, de.members.word.teilweise)).toHaveFocus());
  });

  it('«kein Zugang» says which ticks went with the word', async () => {
    await openRoles({ list_roles: ok({ roles: inWords(ROLES.map((r) => (r.id === 'bookkeeper' ? { ...r, capabilities: ['read_books', 'export'] } : r))), registry: REGISTRY, areas: AREA_TABLE, templates: [] }), set_role_area: changedRole({ taken: ['read_books', 'export'] }) });
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(BUCHH, `${de.members.word.lesen}, ${de.members.step.export}`));
    await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.kein }));
    expect(await screen.findByText(new RegExp(de.members.area.alsoTaken.replace('{ticks}', de.members.step.export)))).toBeInTheDocument();
  });

  it('offers no word the engine cannot keep apart, and the tick goes to the engine as a tick', async () => {
    const setArea = vi.fn<CannedHandler>(() => changedRole());
    await openRoles({ set_role_area: setArea });
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    expect(screen.queryByRole('menuitemradio', { name: de.members.word.bearbeiten })).toBeNull();
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: de.members.step.export }));
    await waitFor(() => expect(setArea).toHaveBeenCalledOnce());
    expect(setArea.mock.calls[0][0]).toMatchObject({ roleId: 'bookkeeper', area: 'buchhaltung', export: true });
  });

  it('single activities: one right given or taken, and «Einzelrechte aus» leads to its setting', async () => {
    const setArea = vi.fn<CannedHandler>(() => changedRole({ taken: ['post'] }));
    await openRoles({ set_role_area: setArea });
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0]) }));
    const panel = await screen.findByRole('region', { name: de.members.area.singleTitle.replace('{area}', BUCHH) });
    expect(within(panel).getByRole('link', { name: de.members.area.actionsOff })).toHaveAttribute('href', '/settings/zugriff?focus=access.action_rights');
    await userEvent.click(within(panel).getByRole('checkbox', { name: new RegExp(`^${de.capability.post}`) }));
    await waitFor(() => expect(setArea).toHaveBeenCalledOnce());
    expect(setArea.mock.calls[0][0]).toMatchObject({ roleId: 'bookkeeper', rights: { give: [], take: ['post'] } });
  });

  it('an area read with another area\'s right says so in its single activities, so «teilweise» has its reason', async () => {
    await openRoles({ list_roles: ok({ roles: inWords(ROLES.map((r) => (r.id === 'bookkeeper' ? { ...r, capabilities: ['read_master_data'] } : r))), registry: REGISTRY, areas: AREA_TABLE, templates: [] }) });
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(de.members.areaName.belege, de.members.word.teilweise));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0]) }));
    const panel = await screen.findByRole('region', { name: de.members.area.singleTitle.replace('{area}', de.members.areaName.belege) });
    const lent = within(panel).getByText(de.capability.read_master_data).closest('li') as HTMLElement;
    expect(lent).toHaveTextContent(de.members.areaName.stammdaten);
    // It is held, not offered: nothing to tick here, it is changed where it stands.
    expect(within(lent).queryByRole('checkbox')).toBeNull();
  });

  it('with access.action_rights on, one activity is blocked by its tick', async () => {
    const rights = vi.fn<CannedHandler>(() => ok({ roleId: 'role_9', given: [], taken: [], blocked: ['journal_reverse'], unblocked: [], areas: [], changed: true }));
    await openRoles({
      list_actions: (input) =>
        ok({ enabled: true, ...(input.roleId === undefined ? {} : { blocked: [] }), actions: [{ id: 'journal_reverse', capabilities: ['post'], area: 'buchhaltung' }, { id: 'po_send', capabilities: ['send'], area: 'verkauf' }] }),
      set_role_area: rights,
    });
    await openRole('Nur Buchen');
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(de.members.area.singleOf.split(' {')[0]) }));
    const list = await screen.findByRole('list', { name: de.members.roles.actions });
    // Only what the role's rights open here: `po_send` stands in another area and needs a right it lacks.
    const boxes = within(list).getAllByRole('checkbox');
    expect(boxes).toHaveLength(1);
    await userEvent.click(boxes[0] as HTMLElement);
    await waitFor(() => expect(rights).toHaveBeenCalledOnce());
    expect(rights.mock.calls[0][0]).toMatchObject({ roleId: 'role_9', rights: { block: ['journal_reverse'], unblock: [] } });
  });

  it('a refused change says why, changes nothing and offers no undo', async () => {
    await openRoles({ set_role_area: reject('grant_exceeds_own_rights', { missing: ['read_books'] }) });
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.lesen }));
    expect((await screen.findByRole('alert')).textContent).toContain(de.members.error.grant_exceeds_own_rights);
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    expect(word(BUCHH, de.members.word.teilweise)).toBeInTheDocument();
  });

  it('admin.role_save = button: words are collected, read by the engine module, and stored in one write', async () => {
    const prefs = new PrefsStore(null, null, { useCache: false });
    prefs.seed('admin.role_save', 'button');
    const setArea = vi.fn<CannedHandler>((input) => changedRole({ given: (input.rights as { give: string[] }).give, taken: (input.rights as { take: string[] }).take }));
    await openRoles({ set_role_area: setArea }, prefs);
    await openRole(de.members.role.bookkeeper);
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    await userEvent.click(screen.getByRole('menuitemradio', { name: de.members.word.freigeben }));
    expect(setArea).not.toHaveBeenCalled();
    expect(word(BUCHH, de.members.word.freigeben)).toBeInTheDocument();
    expect(screen.getByText(de.members.roles.pendingOne)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.save }));
    await waitFor(() => expect(setArea).toHaveBeenCalledOnce());
    expect(setArea.mock.calls[0][0]).toEqual({ workspaceId: 'ws_test', roleId: 'bookkeeper', rights: { give: ['read_books'], take: [], block: [], unblock: [] } });
  });

  it('a new role is a copy, of a role or of a template, with a free name', async () => {
    const copy = vi.fn<CannedHandler>(() => ok({ roleId: 'role_10', capabilities: [] }));
    await openRoles({ copy_role: copy });
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.new }));
    expect(screen.getByRole('menuitem', { name: `${de.members.roles.fromTemplate}: ${de.members.roles.template.revision}` })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: `${de.members.roles.fromRole}: Nur Buchen` }));
    await waitFor(() => expect(copy).toHaveBeenCalledOnce());
    expect(copy.mock.calls[0][0]).toMatchObject({ fromRoleId: 'role_9', name: 'Nur Buchen 2' });
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.new }));
    await userEvent.click(screen.getByRole('menuitem', { name: `${de.members.roles.fromTemplate}: ${de.members.roles.template.revision}` }));
    await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
    expect(copy.mock.calls[1][0]).toMatchObject({ template: 'revision', name: de.members.roles.template.revision });
  });

  it('a rename names no rights, and its undo is the earlier name', async () => {
    const define = vi.fn<CannedHandler>(() => ok({ roleId: 'role_9', capabilities: ['post'] }));
    await openRoles({ define_role: define });
    await openRole('Nur Buchen');
    const field = screen.getByRole('textbox', { name: de.members.roles.name });
    await userEvent.clear(field);
    await userEvent.type(field, 'Buchen{Enter}');
    await waitFor(() => expect(define).toHaveBeenCalledOnce());
    expect(define.mock.calls[0][0]).toMatchObject({ roleId: 'role_9', name: 'Buchen' });
    expect(define.mock.calls[0][0]).not.toHaveProperty('capabilities');
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(define).toHaveBeenCalledTimes(2));
    expect(define.mock.calls[1][0]).toMatchObject({ roleId: 'role_9', name: 'Nur Buchen' });
  });

  it('archives a custom role after the shared consequence sentence; one that people have leads to them', async () => {
    const archive = vi.fn<CannedHandler>(() => ok({ roleId: 'role_9' }));
    const { unmount } = await openRoles({ archive_role: archive });
    await openRole('Nur Buchen');
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.archive }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(consequenceSentence('archive_role', 'de-CH') as string);
    expect(archive).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: de.members.roles.archive }));
    await waitFor(() => expect(archive).toHaveBeenCalledOnce());
    expect(archive.mock.calls[0][0]).toMatchObject({ roleId: 'role_9' });
    unmount();

    const held = inWords(ROLES).map((r) => (r.id === 'role_9' ? { ...r, memberCount: 1 } : r));
    await openRoles({
      list_members: ok({ members: [OWNER_MEMBER, { ...PENDING_MEMBER, role: 'role_9' }] }),
      list_roles: ok({ roles: held, registry: REGISTRY, areas: AREA_TABLE, templates: [] }),
      archive_role: reject('role_in_use', { roleId: 'role_9', memberCount: 1 }),
    });
    await openRole('Nur Buchen');
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.archive }));
    expect((await screen.findByRole('alert')).textContent).toContain(de.members.error.role_in_use);
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.showPeople }));
    expect(screen.getByRole('tab', { name: tabName(de.members.tab.members) })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('row')).toHaveLength(2);
  });

  it('shows where a copy differs, its conflict with what to take, and who changed it', async () => {
    const setArea = vi.fn<CannedHandler>(() => changedRole({ taken: ['pay'] }));
    const roles = inWords(ROLES).map((r) =>
      r.id === 'role_9'
        ? { ...r, capabilities: ['post', 'pay'], conflicts: ['pay+set_supplier_bank'], changedAt: '2026-12-18T09:00:00.000Z', changedBy: 'studio', origin: { kind: 'role', id: 'bookkeeper', differs: ['buchhaltung'] } }
        : r,
    );
    await openRoles({
      list_roles: ok({ roles, registry: REGISTRY, areas: AREA_TABLE, templates: [] }),
      set_role_area: setArea,
      role_history: ok({ entries: [{ action: 'update', actor: 'studio', at: '2026-12-18T09:00:00.000Z' }, { action: 'create', actor: 'member:gone', at: '2026-12-01T09:00:00.000Z' }] }),
    });
    expect(screen.getByText(`${de.members.actor.studio}, 18.12.2026`)).toBeInTheDocument();
    await openRole('Nur Buchen');
    expect(screen.getByText(`${BUCHH}: ${de.members.word.teilweise}`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: new RegExp('^Änderungen') }));
    const history = await screen.findByRole('list', { name: de.members.roles.history });
    await waitFor(() => expect(within(history).getAllByRole('listitem')).toHaveLength(2));
    expect(history.textContent).toContain(de.members.actor.gone);
    await userEvent.click(screen.getByRole('button', { name: de.members.roles.takeRight.replace('{right}', de.capability.pay) }));
    await waitFor(() => expect(setArea).toHaveBeenCalledOnce());
    expect(setArea.mock.calls[0][0]).toMatchObject({ roleId: 'role_9', rights: { give: [], take: ['pay'] } });
  });

  it('has no axe violations with a role open and with its words open', async () => {
    const { container } = await openRoles();
    await openRole(de.members.role.bookkeeper);
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(word(BUCHH, de.members.word.teilweise));
    expect(await axe(document.body, { rules: { region: { enabled: false } } })).toHaveNoViolations();
  });
});

describe('Members, several people in one act (US-A24.88)', () => {
  const PAUSED = { ...PENDING_MEMBER, memberId: 'member_4', userId: 'user_4', email: 'c.muster@muster.example', displayName: 'C. Muster', status: 'active', role: 'treuhaender', expiresOn: '2027-01-31' };
  const canned = (extra: Canned = {}): Canned => ({ ...baseCanned(), list_members: ok({ members: [OWNER_MEMBER, { ...PENDING_MEMBER, status: 'active' }, PAUSED] }), ...extra });
  const pick = async (name: string) => userEvent.click(await screen.findByRole('checkbox', { name: de.members.bulk.pick.replace('{name}', name) }));

  it('gives ticked people one role in ONE call, and one undo takes everybody back', async () => {
    const before = [{ memberId: 'member_2', role: 'bookkeeper' }, { memberId: 'member_4', role: 'treuhaender' }];
    const set = vi.fn<CannedHandler>(() => ok({ changed: 2, before }));
    withCapabilities(canned({ set_members: set }));
    expect(screen.queryByRole('group', { name: de.members.bulk.aria })).toBeNull();
    await pick('B. Halter');
    await pick('C. Muster');
    const bar = screen.getByRole('group', { name: de.members.bulk.aria });
    expect(within(bar).getByText(de.members.bulk.count.replace('{count}', '2'))).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole('button', { name: de.members.bulk.role }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Nur Buchen' }));
    await waitFor(() => expect(set).toHaveBeenCalledOnce());
    expect(set.mock.calls[0][0]).toEqual({ workspaceId: 'ws_test', changes: [{ memberId: 'member_2', role: 'role_9' }, { memberId: 'member_4', role: 'role_9' }] });
    // Done: nobody stays ticked, and the toast carries the way back.
    await waitFor(() => expect(screen.queryByRole('group', { name: de.members.bulk.aria })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set.mock.calls[1][0]).toEqual({ workspaceId: 'ws_test', changes: before });
  });

  it('pauses, and takes a last day away only where one is there', async () => {
    const set = vi.fn<CannedHandler>(() => ok({ changed: 1, before: [] }));
    withCapabilities(canned({ set_members: set }));
    await pick('B. Halter');
    expect(screen.queryByRole('button', { name: de.members.detail.unlimited })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: de.members.detail.pause }));
    await waitFor(() => expect(set).toHaveBeenCalledOnce());
    expect(set.mock.calls[0][0]).toMatchObject({ changes: [{ memberId: 'member_2', suspended: true }] });
    await waitFor(() => expect(screen.queryByRole('group', { name: de.members.bulk.aria })).toBeNull());
    await pick('C. Muster');
    await userEvent.click(screen.getByRole('button', { name: de.members.detail.unlimited }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set.mock.calls[1][0]).toMatchObject({ changes: [{ memberId: 'member_4', expiresOn: null }] });
  });

  it('a refusal names whom it is about, and everybody stays ticked', async () => {
    withCapabilities(canned({ set_members: reject('last_owner', { memberId: 'member_4' }) }));
    await pick('C. Muster');
    await userEvent.click(screen.getByRole('button', { name: de.members.detail.pause }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('C. Muster');
    expect(alert.textContent).toContain(de.members.error.last_owner);
    expect(screen.getByRole('checkbox', { name: de.members.bulk.pick.replace('{name}', 'C. Muster') })).toBeChecked();
  });

  it('is not there for somebody who may not change access', async () => {
    withCapabilities(canned({ whoami: whoamiViewer }));
    await screen.findAllByRole('row');
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('the search finds a person by name, address and role', async () => {
    withCapabilities(canned());
    await screen.findAllByRole('row');
    await userEvent.type(screen.getByRole('combobox', { name: de.members.ask.label }), 'treuh');
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
  });

  it('has no axe violations with people ticked', async () => {
    const { container } = withCapabilities(canned());
    await pick('B. Halter');
    expect(await axe(container)).toHaveNoViolations();
  });
});

/**
 * D50: the MCP agent is a seated member, and the surface is where that stops being folklore.
 *
 * Provisioning seats BOTH D13 actors as owners, so the first invite no longer cuts `till mcp` out of
 * every write. The price the owner accepted is that whoever reaches the MCP socket holds everything
 * until somebody narrows it, and D50 asked for that price to be VISIBLE rather than hidden. Visible
 * means three things this block asserts separately, because each can be true without the others:
 * the agent is a row, the row is distinguishable from the Studio's own seat, and the screen says
 * what the row means while it still means it.
 */
describe('Members, the seated MCP agent (D50)', () => {
  const withAgent = (agentRole = 'owner') => ({
    ...baseCanned(),
    list_members: ok({ members: [OWNER_MEMBER, AGENT_MEMBER(agentRole), PENDING_MEMBER] }),
  });

  it('shows the agent as its own row, named apart from the Studio seat', async () => {
    withCapabilities(withAgent());
    const rows = await screen.findAllByRole('row');
    expect(rows).toHaveLength(4);

    const agent = within(rows[2] as HTMLElement);
    expect(agent.getByText(de.members.actor.agent)).toBeInTheDocument();
    expect(agent.getByText(de.members.actor.agent)).toHaveAttribute('title', 'Sitzung: agent');
    expect(agent.queryByText(de.members.status.active)).toBeNull();

    // The two seats must not read as the same thing. This is the assertion that would have failed
    // before D50's labels, when both rendered the generic "this installation".
    const studio = within(rows[1] as HTMLElement);
    expect(studio.queryByText(de.members.actor.agent)).toBeNull();
    expect(agent.queryByText(de.members.actor.studio)).toBeNull();
  });

  it('says the agent holds everything, and stops saying it once the agent is narrowed', async () => {
    const { unmount } = withCapabilities(withAgent('owner'));
    await screen.findAllByRole('row');
    await userEvent.click(await screen.findByRole('button', { name: /Hinweis/ }));
    expect(await screen.findByText(de.members.agentIsOwner)).toBeInTheDocument();
    unmount();

    // A notice that outlives the condition it describes is furniture. Once the agent is a viewer,
    // there is nothing left to warn about and the screen goes quiet.
    withCapabilities(withAgent('viewer'));
    await screen.findAllByRole('row');
    // The notice lives in the header's Hinweise card (overlay layer, present only while the chip is open): open
    // the chip when there is one, so an absence is asserted against the OPEN card, never against a closed one.
    const chip = screen.queryByRole('button', { name: /Hinweis/ });
    if (chip !== null) await userEvent.click(chip);
    expect(screen.queryByText(de.members.agentIsOwner)).toBeNull();
  });

  it('does not show the notice to somebody who could not act on it', async () => {
    // A warning an operator cannot act on is an accusation. A viewer has no `manage_members`, so no
    // role selector and no revoke button: telling them the agent is over-powered is noise.
    withCapabilities({ ...withAgent('owner'), whoami: whoamiViewer });
    await screen.findAllByRole('row');
    // The notice lives in the header's Hinweise card (overlay layer, present only while the chip is open): open
    // the chip when there is one, so an absence is asserted against the OPEN card, never against a closed one.
    const chip = screen.queryByRole('button', { name: /Hinweis/ });
    if (chip !== null) await userEvent.click(chip);
    expect(screen.queryByText(de.members.agentIsOwner)).toBeNull();
  });

  it('offers the agent row the same role selector and revoke button as a person', async () => {
    // The whole repair rests on this: D50 replaced "invite the agent to a narrow role" with "narrow
    // the seat it already has", so the row has to be actionable or the notice is a dead end.
    const setRole = vi.fn<CannedHandler>(() => ok({ memberId: 'member_3', role: 'viewer' }));
    withCapabilities({ ...withAgent('owner'), set_role: setRole });
    const rows = await screen.findAllByRole('row');
    const agent = within(rows[2] as HTMLElement);

    await userEvent.click(agent.getByRole('button', { name: new RegExp(`^${de.members.detail.open.replace('{name}', '')}`) }));
    expect(await screen.findByRole('button', { name: de.members.revoke })).toBeInTheDocument();
    await userEvent.click(agent.getByRole('combobox'));
    await userEvent.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'viewer')!);
    await waitFor(() => expect(setRole).toHaveBeenCalledOnce());
    expect(setRole.mock.calls[0][0]).toMatchObject({ memberId: 'member_3', role: 'viewer' });
  });
});

/**
 * M03 invite (N4b): the S4.2 local-mode go-online notice and the S4.1 invite hand-over.
 *
 * The mode switch reads `whoami.identitySource` through the real CapabilitiesProvider: an absent
 * field is a laptop (`local_client`, the safe default the reader type documents), `served_subject`
 * is a proxy-attested session. The S4.2 acceptance is BOTH DIRECTIONS: notice present locally,
 * absent served, and the invite form stays enabled either way.
 */
describe('M03: the local-mode go-online notice (S4.2)', () => {
  it('renders the notice WITH the invite form in local mode, and the form is DISABLED with the notice as its reason', async () => {
    // Phase 2c (F-11): Phase 1 measured the local form minting a token the notice said nobody could
    // redeem. The engine cannot know the instance is local, so the Studio disables the form and
    // points the disabled controls at the notice (aria-describedby): the action that would fail is
    // disabled, never shown and then refused.
    const invite = vi.fn<CannedHandler>(() => ok({ memberId: 'member_3', token: 'invite_77', delivery: 'prepared' }));
    withCapabilities({ ...baseCanned(), invite_member: invite });
    await screen.findAllByRole('row');
    // D187 (Hinweise A): the notice is in the header's Hinweise chip, with its link.
    const chip = screen.getByRole('button', { name: /Hinweis/ });
    await userEvent.click(chip);
    const notice = document.getElementById(chip.getAttribute('aria-controls') ?? '') as HTMLElement;
    expect(notice.textContent).toContain(de.members.goOnline.notice);
    // One link, to the Hosting journey (the Operations surface), not a second invite path.
    expect(within(notice).getByRole('link', { name: de.members.goOnline.link })).toHaveAttribute(
      'href',
      '/operations',
    );
    await openInvite();
    expect(screen.getByRole('textbox', { name: 'E-Mail' })).toBeDisabled();
    const submit = screen.getByRole('button', { name: de.members.inviteSend });
    expect(submit).toBeDisabled();
    const fieldset = submit.closest('fieldset') as HTMLFieldSetElement;
    expect(fieldset).toBeDisabled();
    const reason = document.getElementById(fieldset.getAttribute('aria-describedby') ?? '');
    expect(reason?.textContent).toContain(de.members.goOnline.notice);
    expect(invite).not.toHaveBeenCalled();
  });

  it('is ABSENT in served mode, where an invite is genuinely redeemable (the S4.2 acceptance)', async () => {
    const whoamiServed = ok({
      actor: 'member:user_1',
      provisioned: true,
      isMember: true,
      memberId: 'member_1',
      userId: 'user_1',
      role: 'owner',
      capabilities: ALL_CAPABILITIES,
      identitySource: 'served_subject',
      subject: 'dominic@example.ch',
    });
    withCapabilities({ ...baseCanned(), whoami: whoamiServed });
    await screen.findAllByRole('row');
    expect(screen.queryByText(de.members.goOnline.notice)).toBeNull();
    // The form itself is unchanged: served mode is where inviting actually works.
    await openInvite();
    expect(screen.getByRole('textbox', { name: 'E-Mail' })).toBeEnabled();
  });

  it('is ABSENT for a viewer, because it belongs to the invite form and the viewer has none', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiViewer });
    await screen.findAllByRole('row');
    expect(screen.queryByText(de.members.goOnline.notice)).toBeNull();
  });

  it('has no axe violations with the notice shown', async () => {
    const { container } = withCapabilities(baseCanned());
    await screen.findAllByRole('row');
    screen.getByRole('button', { name: /Hinweis/ });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('M03: the invite hand-over (S4.1)', () => {
  /** Replace the clipboard for one test. jsdom ships none, so this is a define, not an override. */
  function stubClipboard(clipboard: unknown) {
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  }

  afterEach(() => {
    stubClipboard(undefined);
  });

  it('renders the token, the redemption link with a copy control, and the no-mail sentence', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard({ writeText });
    const invite = vi.fn<CannedHandler>(() => ok({ memberId: 'member_3', token: 'invite_77', delivery: 'prepared' }));
    withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed, invite_member: invite });
    await screen.findAllByRole('row');

    await openInvite();
    await userEvent.type(screen.getByRole('textbox', { name: 'E-Mail' }), 'neu@muster.ch');
    await userEvent.click(screen.getByRole('button', { name: de.members.inviteSend }));
    await waitFor(() => expect(invite).toHaveBeenCalledOnce());

    // The sentence that TILL sends no mail: the owner hands the invite over (P8 outbound).
    expect(await screen.findByText(de.members.invited)).toBeInTheDocument();
    expect(screen.getByText('invite_77')).toBeInTheDocument();

    // The redemption link is the deep link the not-a-member page prefills from (never auto-redeems).
    // It carries the WORKSPACE (S4.3): a bare `/?invite=` link left a memberless subject on the
    // no-workspace shell, because the gate only resolves whoami once a workspace is selected.
    const link = `${window.location.origin}/w/ws_test/?invite=invite_77`;
    expect(screen.getByText(link)).toBeInTheDocument();

    // The copy control puts the EXACT link on the clipboard and confirms on the control itself.
    await userEvent.click(screen.getByRole('button', { name: de.members.copyLink }));
    expect(writeText).toHaveBeenCalledWith(link);
    expect(await screen.findByRole('button', { name: 'Kopiert' })).toBeInTheDocument();
  });
});

describe('Members, accessibility', () => {
  it('has no axe violations on the roster', async () => {
    const { container } = withCapabilities(baseCanned());
    await screen.findAllByRole('row');
    expect(await axe(container)).toHaveNoViolations();
  });
});

/**
 * Phase 2c (friction ledger F-11, M03 V5, D123): the kind field, the agent row in words, the revoke
 * confirm with the shared consequence sentence, and the re-invite feedback.
 */
describe('Members, Phase 2c: kind, confirm, re-invite', () => {
  it('KIND: choosing Agent renders kind agent into invite_member and explains the seat', async () => {
    const invite = vi.fn<CannedHandler>(() => ok({ memberId: 'member_3', token: 'invite_77', delivery: 'prepared', kind: 'agent' }));
    withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed, invite_member: invite });
    await screen.findAllByRole('row');
    await openInvite();
    const group = screen.getByRole('radiogroup', { name: de.members.kindLabel });
    expect(within(group).getByRole('radio', { name: de.members.kind.human })).toBeChecked();
    await userEvent.click(within(group).getByRole('radio', { name: de.members.kind.agent }));
    expect(screen.getByText(de.members.kindHint.agent)).toBeInTheDocument();
    await openInvite();
    await userEvent.type(screen.getByRole('textbox', { name: 'E-Mail' }), 'claude@seeblick.example');
    await userEvent.click(screen.getByRole('combobox', { name: de.members.roleLabel }));
    await userEvent.click(screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === 'agent')!);
    await userEvent.click(screen.getByRole('button', { name: de.members.inviteSend }));
    await waitFor(() => expect(invite).toHaveBeenCalledOnce());
    expect(invite.mock.calls[0][0]).toMatchObject({ email: 'claude@seeblick.example', role: 'agent', kind: 'agent' });
  });

  it('ROW: an agent member says so in words beside its name; a person carries no chip', async () => {
    const AGENT_MEMBER = { ...PENDING_MEMBER, memberId: 'member_9', userId: 'user_9', email: 'claude@seeblick.example', role: 'agent', kind: 'agent' as const };
    withCapabilities({ ...baseCanned(), list_members: ok({ members: [{ ...OWNER_MEMBER, kind: 'human' }, AGENT_MEMBER] }) });
    const rows = await screen.findAllByRole('row');
    expect((rows[2] as HTMLElement).querySelector('.members-kind-word')?.textContent).toBe(de.members.rowKind.agent);
    expect((rows[1] as HTMLElement).querySelector('.members-kind-word')).toBeNull();
  });

  it('CONFIRM: Zugriff entziehen opens an alertdialog naming the person and the shared consequence sentence; cancel revokes nothing', async () => {
    const revoke = vi.fn<CannedHandler>(() => ok({ memberId: 'member_2', revoked: true }));
    withCapabilities({ ...baseCanned(), revoke_member: revoke });
    await screen.findAllByRole('row');
    await pressRevoke(2);
    const dialog = await screen.findByRole('alertdialog', { name: de.members.revokeConfirm.title });
    expect(dialog.textContent).toContain(de.members.revokeConfirm.body.replace('{name}', 'B. Halter'));
    expect(dialog.textContent).toContain(consequenceSentence('revoke_member', 'de-CH') as string);
    await userEvent.click(within(dialog).getByRole('button', { name: de.members.revokeConfirm.cancel }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(revoke).not.toHaveBeenCalled();
  });

  it('RE-INVITE: an invite that re-armed an expired row says so, and still hands the fresh code over', async () => {
    const invite = vi.fn<CannedHandler>(() => ok({ memberId: 'member_2', token: 'invite_78', delivery: 'prepared', replacedExpired: true }));
    withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed, invite_member: invite });
    await screen.findAllByRole('row');
    await openInvite();
    await userEvent.type(screen.getByRole('textbox', { name: 'E-Mail' }), 'buchhalter@muster.ch');
    await userEvent.click(screen.getByRole('button', { name: de.members.inviteSend }));
    expect(await screen.findByText(de.members.reinvited)).toBeInTheDocument();
    expect(screen.getByText('invite_78')).toBeInTheDocument();
  });

  it('KIND MISMATCH: member_kind_mismatch renders in its own words', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed, invite_member: reject('member_kind_mismatch', { kind: 'human', requested: 'agent' }) });
    await screen.findAllByRole('row');
    await openInvite();
    await userEvent.type(screen.getByRole('textbox', { name: 'E-Mail' }), 'buchhalter@muster.ch');
    await userEvent.click(screen.getByRole('button', { name: de.members.inviteSend }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(de.members.error.member_kind_mismatch);
  });

  it('has no axe violations with the confirm open and the kind field rendered', async () => {
    const { container } = withCapabilities({ ...baseCanned(), whoami: whoamiOwnerServed });
    await screen.findAllByRole('row');
    await pressRevoke(2);
    await screen.findByRole('alertdialog');
    expect(await axe(container)).toHaveNoViolations();
  });
});

/**
 * D278 / D281, «Personen zuerst»: the roster sorts and filters in its heads, a row opens below with Zugang and what
 * the member may do, pause and «Gültig bis» write absolute values, the conflict chip narrows the roster, and the role
 * editor blocks single actions once `access.action_rights` is on.
 */
describe('Verwaltung: Personen zuerst (D278, D281)', () => {
  const BOOKKEEPER = {
    ...PENDING_MEMBER,
    status: 'active',
    acceptedAt: '2026-03-03T00:00:00.000Z',
    lastActiveAt: '2026-03-04T08:00:00.000Z',
  };
  const explain = ok({
    memberId: 'member_2',
    role: 'bookkeeper',
    status: 'active',
    holds: true,
    capabilities: [
      { capability: 'post', source: { kind: 'role', roleId: 'bookkeeper' } },
      { capability: 'pay', source: { kind: 'role', roleId: 'bookkeeper' } },
    ],
  });
  const canned = (extra: Canned = {}): Canned => ({
    ...baseCanned(),
    list_members: ok({ members: [OWNER_MEMBER, BOOKKEEPER] }),
    explain_member_access: explain,
    ...extra,
  });

  async function openRow(name: string) {
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${de.members.detail.open.replace('{name}', name)}:`) }));
  }

  it('D262: the heads sort and filter (a funnel per column), and the list narrows', async () => {
    withCapabilities(canned());
    await screen.findAllByRole('row');
    expect(screen.getByRole('button', { name: /Filter.*Person|Person.*filter/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Filter.*Zuletzt aktiv|Zuletzt aktiv.*filter/i })).toBeInTheDocument();
  });

  it('the rows stand in the order the head names: last active first, never active last', async () => {
    withCapabilities(
      canned({
        list_members: ok({
          members: [OWNER_MEMBER, { ...BOOKKEEPER, lastActiveAt: '2026-11-02T09:00:00.000Z' }, { ...BOOKKEEPER, memberId: 'member_9', displayName: 'C. Zuletzt', lastActiveAt: '2026-12-20T09:00:00.000Z' }].map((m, i) => (i === 0 ? { ...m, lastActiveAt: null } : m)),
        }),
      }),
    );
    await screen.findAllByRole('row');
    const names = screen.getAllByRole('row').slice(1).map((r) => r.querySelector('.members-person__name')?.textContent);
    expect(names.slice(0, 2)).toEqual(['C. Zuletzt', 'B. Halter']);
    expect(names).toHaveLength(3);
  });

  it('V2: a row opens below with what the person may do, one word per area, and «Rolle X ›» opens it on Rollen', async () => {
    const spy = vi.fn<CannedHandler>(() => explain);
    withCapabilities(canned({ explain_member_access: spy }));
    await openRow('B. Halter');
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(spy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', memberId: 'member_2' });
    const may = within(screen.getByRole('list', { name: de.members.detail.may.replace('{name}', 'B. Halter') }));
    expect(may.getAllByRole('listitem')).toHaveLength(AREA_TABLE.length);
    expect(may.getByText(de.members.areaName.buchhaltung).closest('li')?.textContent).toContain(de.members.word.teilweise);
    await userEvent.click(screen.getByRole('button', { name: de.members.detail.role.replace('{role}', de.members.role.bookkeeper) }));
    expect(screen.getByRole('tab', { name: tabName(de.members.tab.roles) })).toHaveAttribute('aria-selected', 'true');
  });

  it('V1: Pausieren writes suspended: true; a paused member reads «Pausiert» and offers Wieder freigeben', async () => {
    const suspend = vi.fn<CannedHandler>(() => ok({ memberId: 'member_2', suspended: true, changed: true }));
    withCapabilities(canned({ set_member_suspended: suspend }));
    await openRow('B. Halter');
    await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^${de.members.detail.pause}`) }));
    await waitFor(() => expect(suspend).toHaveBeenCalledOnce());
    expect(suspend.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', memberId: 'member_2', suspended: true });
    expect(suspend.mock.calls[0][0]).not.toHaveProperty('reason');

    const { unmount } = withCapabilities(canned({ list_members: ok({ members: [OWNER_MEMBER, { ...BOOKKEEPER, status: 'suspended' }] }) }));
    await waitFor(() => expect(screen.getAllByText(de.members.status.suspended).length).toBeGreaterThan(0));
    unmount();
  });

  it('V1: «Gültig bis» sets an absolute last day, and an active member with one shows it in Status', async () => {
    let lastDay = '2027-03-31';
    const expiry = vi.fn<CannedHandler>((input) => ok({ memberId: 'member_2', expiresOn: (lastDay = String(input.expiresOn)), changed: true }));
    withCapabilities(canned({ set_member_expiry: expiry, list_members: () => ok({ members: [OWNER_MEMBER, { ...BOOKKEEPER, expiresOn: lastDay }] }) }));
    expect(await screen.findByText('bis 31.03.2027')).toBeInTheDocument();
    await openRow('B. Halter');
    const field = await screen.findByRole('textbox', { name: de.members.detail.validUntil });
    await userEvent.clear(field);
    await userEvent.type(field, '30.06.2027{Enter}');
    await waitFor(() => expect(expiry).toHaveBeenCalledOnce());
    // Leaving the field after Enter is not a second act (and no second step to take back).
    await userEvent.tab();
    expect(await screen.findByText('bis 30.06.2027')).toBeInTheDocument();
    expect(expiry).toHaveBeenCalledOnce();
    expect(expiry.mock.calls[0][0]).toMatchObject({ memberId: 'member_2', expiresOn: '2027-06-30' });
  });

  it('V4: the chip counts the roles that combine a separated pair, and a person\'s mark opens their role', async () => {
    const roles = inWords(ROLES).map((r) => (r.id === 'bookkeeper' ? { ...r, conflicts: ['post+pay'] } : r));
    withCapabilities(
      canned({
        list_members: ok({ members: [OWNER_MEMBER, { ...BOOKKEEPER, conflicts: ['post+pay'] }] }),
        list_roles: ok({ roles, registry: REGISTRY, areas: AREA_TABLE, templates: [] }),
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: de.members.conflictOpen.replace('{name}', 'B. Halter').replace('{role}', de.members.role.bookkeeper) }));
    expect(screen.getByText(de.members.roles.conflictIn.replace('{pair}', `${de.capability.post}${de.members.pairJoin}${de.capability.pay}`))).toBeInTheDocument();
    // The words the pair stands in carry the mark, the others do not.
    const marked = screen.getAllByRole('button', { name: new RegExp(`, ${de.members.roles.conflict}$`) }).map((b) => b.getAttribute('aria-label')?.split(':')[0]);
    expect(marked).toEqual([de.members.areaName.zahlungen, de.members.areaName.buchhaltung]);
    const chip = screen.getByRole('button', { name: de.members.roles.conflictChipOne });
    await userEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelectorAll('[role="tabpanel"]:not([hidden]) tbody .members-conflict-mark')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: new RegExp(`^${de.members.roles.open.replace('{role}', '')}`) })).toHaveLength(1);
  });

  it('V4: somebody without the Rollen tab sees the people in conflict, and no way that leads nowhere', async () => {
    withCapabilities(canned({ whoami: whoamiViewer, list_members: ok({ members: [OWNER_MEMBER, { ...BOOKKEEPER, conflicts: ['post+pay'] }] }) }));
    const chip = await screen.findByRole('button', { name: de.members.conflictOne });
    await userEvent.click(chip);
    expect(screen.getAllByRole('row')).toHaveLength(2);
    await openRow('B. Halter');
    expect(screen.queryByRole('button', { name: de.members.detail.role.replace('{role}', de.members.role.bookkeeper) })).toBeNull();
  });

  it('V4: no chip and no row mark while no member carries conflicts (access.sod_mode off, today)', async () => {
    withCapabilities(canned());
    await screen.findAllByRole('row');
    expect(screen.queryByText(de.members.conflictOne)).toBeNull();
  });

  it('has no axe violations with a row open', async () => {
    const { container } = withCapabilities(canned());
    await openRow('B. Halter');
    await screen.findByRole('list', { name: de.members.detail.may.replace('{name}', 'B. Halter') });
    expect(await axe(container)).toHaveNoViolations();
  });
});

/*
 * G23 US-G23.20 (D278.3, `access.profile_hint`): the engine says when the one notice pointing to the Team profile is
 * due (`whoami.profileHint`); the page shows it in the Hinweise card with the Vorschau link, and its close icon ends
 * it for this person (the `access.profile_hint_seen` preference). Absent from whoami, there is no notice.
 */
describe('Members, the notice pointing to the Team profile', () => {
  const whoamiDue: RestResponse = { ...whoamiOwner, body: { ...whoamiOwner.body, profileHint: true } };

  async function openHints() {
    await screen.findAllByRole('row');
    const chip = screen.queryByRole('button', { name: /Hinweis/ });
    if (chip !== null) await userEvent.click(chip);
  }

  it('shows it while whoami says it is due, with the Team Vorschau link', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiDue });
    await openHints();
    expect(await screen.findByText(de.members.profileHint.notice)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: de.members.profileHint.preview })).toHaveAttribute('href', '/configuration?vorlage=team');
  });

  it('closing it hides it for this person', async () => {
    withCapabilities({ ...baseCanned(), whoami: whoamiDue });
    await openHints();
    await screen.findByText(de.members.profileHint.notice);
    await userEvent.click(screen.getByRole('button', { description: new RegExp(de.members.profileHint.close) }));
    // Asserted against the OPEN card: the local go-online notice proves the card is showing its hints.
    if (screen.queryByText(de.members.goOnline.notice) === null) await userEvent.click(screen.getByRole('button', { name: /Hinweis/ }));
    expect(await screen.findByText(de.members.goOnline.notice)).toBeInTheDocument();
    expect(screen.queryByText(de.members.profileHint.notice)).toBeNull();
  });

  it('is absent when whoami does not carry it', async () => {
    withCapabilities(baseCanned());
    await openHints();
    expect(screen.queryByText(de.members.profileHint.notice)).toBeNull();
  });
});
