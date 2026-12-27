/**
 * The company profile, C «Pro Kanal» (owner pick of 23.12.2026; docs/ux/company-profile.md). One line per place the
 * company shows up, what it shows there and whether it is ready; a line opens below itself with its fields. Two more
 * tabs: every company, and every change.
 *
 * A value is stored when its field is left (S23); one «Speichern» for all is the choice of
 * `setup.profile_saving`. A refusal stands under its field with what was typed, and the way back to what is stored.
 *
 * The address is stored as one, once somebody goes on from it, and only against the version they saw. Its order of events
 * is `addressDraft.ts` and its state stands beside the pages (`addressStore.ts`); this page tells it what happens and draws it.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { usePageParams } from '../../../lib/addressState';

import { useWorkspaceId } from '../../../app/workspace';
import { HeadSearch } from '../../../components/HeadSearch';
import { PageViewMenu } from '../../../components/PageViewMenu';
import { Select } from '../../../components/Select';
import { SurfaceHeader } from '../../../components/SurfaceHeader';
import { SurfaceHelp } from '../../../components/SurfaceHelp';
import { Tabs } from '../../../components/Tabs';
import { Tooltip } from '../../../components/Tooltip';
import { ErrorBanner, PermissionDenied } from '../../../components/states';
import { AlertGlyph, LockGlyph } from '../../../components/states/glyphs';
import { useUndo } from '../../../components/workspace/useUndo';
import { useI18n } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { isErr, type Err } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { usePref } from '../../../lib/prefs';
import { drawn, valuesOfAddress, waits, type AddressField, type Held } from './addressDraft';
import { now, useAddress } from './addressStore';
import { useFields } from './fieldStore';
import { Changes } from './Changes';
import { Channels } from './Channels';
import { Companies, isIncomplete, type CompanyRow } from './Companies';
import {
  ADDRESS_FIELDS, FIELDS, FIX, LEAD, ROW_OF, channelsOf, firstMissing, followOf, read, valuesOf, writeOf,
  type Change, type Channel, type ChannelId, type FieldKey, type Follower, type Profile, type Values, type Write,
} from './model';
import { wholeAddress } from './AddressPair';
import { useLeftAddress } from './useLeftAddress';
import { usePhone } from '../../Accounts/usePhone';
import './profile.css';

const TABS = ['profile', 'companies', 'changes'] as const;
type TabId = (typeof TABS)[number];
/** The tab «Änderungen» reads this many, the newest first. */
const CHANGES_READ = 200;

type Load = { kind: 'loading' } | { kind: 'denied' } | { kind: 'error'; error: Err } | { kind: 'ready'; profile: Profile; ebill: string | null; changes: Change[] };
/** A field that could not be stored: the word for why, or the engine's own answer. */
export type Refusal = { why: string } | { error: Err };
/** By field. The address says its own (`addressDraft.ts`). */
export type Refused = Partial<Record<FieldKey, Refusal>>;
/** What a document or an export prints; the rest is said without «ab dem nächsten Beleg». */
const PRINTED: readonly FieldKey[] = ['name', 'creditorName', 'street', 'buildingNo', 'zip', 'town', 'country', 'uid', 'mwstNo', 'defaultPaymentTermsDays', 'iban'];

const NOTHING = (): false => false;
const without = <T extends object>(was: T, field: FieldKey): T => Object.fromEntries(Object.entries(was).filter(([f]) => f !== field)) as T;
/** The first line that shows this field. */
const showing = (channels: readonly Channel[], field: FieldKey): ChannelId => channels.find((c) => c.rows.some((r) => ROW_OF[field].includes(r)))?.id ?? 'documents';
const isAddress = (f: FieldKey): f is AddressField => (ADDRESS_FIELDS as readonly string[]).includes(f);

export function ProfilePage() {
  const { t, locale } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId() as string;
  const canManage = useCan(CAP.manageSettings);
  const phone = usePhone();
  const [params, setParams] = usePageParams();
  const [saving] = usePref<string>('setup.profile_saving');
  const withButton = saving === 'button';

  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [companies, setCompanies] = useState<CompanyRow[] | Err | null>(null);
  const [{ typed, like, refused }, change, fieldStore] = useFields(workspaceId);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState(false);
  const [open, setOpen] = useState<ChannelId | null | undefined>(undefined);
  const [goTo, setGoTo] = useState<string | null>(null);

  const tab: TabId = TABS.find((x) => x === params.get('tab')) ?? 'profile';
  const go = (next: TabId) =>
    setParams((was) => {
      const q = new URLSearchParams(was);
      if (next === 'profile') q.delete('tab');
      else q.set('tab', next);
      return q;
    }, { replace: true });

  // The page outlives a change of company: an answer for the company that was open is dropped.
  const at = useRef(workspaceId);
  at.current = workspaceId;
  const [address, addresses] = useAddress(workspaceId);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const readProfile = useCallback(async (): Promise<Load> => {
    const began = now();
    const [profile, ebill] = await Promise.all([
      client.call('get_company_profile', { workspaceId, changes: CHANGES_READ }),
      client.call('get_ebill_config', { workspaceId }),
    ]);
    if (isErr(profile.body)) return ['permission_denied', 'forbidden'].includes(profile.body.error) ? { kind: 'denied' } : { kind: 'error', error: profile.body };
    const body = profile.body as unknown as { profile?: Profile; changes?: Change[] };
    // Who may not read the sales setup sees the profile without the biller id, never an empty one.
    const config = isErr(ebill.body) ? undefined : (ebill.body as unknown as { config?: { billerPid?: string } | null }).config;
    if (body.profile !== undefined) addresses.read(workspaceId, { values: valuesOfAddress(body.profile.creditorAddress), version: body.profile.addressVersion ?? '' }, began);
    return { kind: 'ready', profile: body.profile ?? {}, ebill: isErr(ebill.body) ? null : (config?.billerPid ?? ''), changes: body.changes ?? [] };
  }, [client, workspaceId, addresses]);

  const reload = useCallback(async (): Promise<Load> => {
    const next = await readProfile();
    if (at.current === workspaceId) setLoad(next);
    return next;
  }, [readProfile, workspaceId]);

  const readCompanies = useCallback(async () => {
    const { body } = await client.call('list_workspaces', {});
    setCompanies(isErr(body) ? body : ((body as unknown as { workspaces?: CompanyRow[] }).workspaces ?? []));
  }, [client]);

  const profile = load.kind === 'ready' ? load.profile : null;
  /** The address the book holds as far as this person was told: what a draft began from, or what a refusal showed. */
  const known: Held | null = address.at === 'rest' ? address.held : address.at === 'refused' ? address.book : address.back.held;
  const stored = useMemo<Values | null>(() => (load.kind === 'ready' ? { ...valuesOf(load.profile, load.ebill ?? ''), ...(known?.values ?? {}) } : null), [load, known]);

  const write = useCallback(async ({ verb, input }: Write) => (await client.call(verb, { workspaceId, ...input })).body, [client, workspaceId]);

  // Only the line that says what happened: going back is not offered here (docs/ux/company-profile.md, «Going back»).
  const { say: sayLine, hush, line: saidLine } = useUndo({ canUndo: NOTHING, undo: NOTHING });
  /** What the line speaks of: it goes as soon as that is typed in again, so «gespeichert» never stands beside «nicht gespeichert». */
  const about = useRef<FieldKey | 'address' | null>(null);
  const say = useCallback((text: string, of: FieldKey | 'address' | null = null) => {
    about.current = of;
    sayLine(text);
  }, [sayLine]);

  const label = (field: string): string => t(`company.field.${field}`);
  /** One write after the other: the next field is judged against what the one before it left. */
  function queue(work: () => Promise<void>): Promise<void> {
    const run = chain.current.then(work, work);
    chain.current = run;
    return run;
  }

  useEffect(() => {
    setLoad({ kind: 'loading' });
    setOpen(undefined);
    hush();
    void reload();
  }, [reload, hush]);
  useEffect(() => {
    void readCompanies();
  }, [readCompanies, workspaceId]);

  /** «Gespeichert», and from when it counts where something prints it. A company name the invoices do not take says no more than that. */
  const saved = (field: FieldKey, held: Values | null): string => {
    const prints = PRINTED.includes(field) && !(field === 'name' && held !== null && held.creditorName !== '' && held.creditorName !== held.name);
    return t(prints ? 'company.savedOne' : 'company.savedPlain', { field: label(field) });
  };

  /**
   * Stores what was typed in these fields, and what is to be like another value. Judged against what the engine holds when
   * the write runs, not against what the page drew: somebody else may have stored since.
   */
  const store = useCallback(
    (given: readonly FieldKey[], values: Partial<Values>, likes: readonly Follower[] = []) => {
      return queue(async () => {
        // The company name before the name on invoices and the UID before its number: what is given for the second one counts.
        const fields = FIELDS.filter((f) => given.includes(f));
        const why: Refused = {};
        const done: FieldKey[] = [];
        const stuck = [...likes];
        let kept = 0;
        let last: FieldKey | null = null;
        const send = async (call: Write, field: FieldKey): Promise<boolean> => {
          const body = await write(call);
          if (isErr(body)) {
            why[field] = { error: body };
            return false;
          }
          kept += 1;
          last ??= field;
          return true;
        };
        const fresh = await reload();
        if (fresh.kind === 'error') for (const f of [...fields, ...likes]) why[f] = { error: fresh.error };
        else if (fresh.kind === 'ready') {
          const held = valuesOf(fresh.profile, fresh.ebill ?? '');
          const next: Values = { ...held };
          for (const f of fields) {
            const r = read(f, values[f] ?? held[f]);
            if ('why' in r) why[f] = { why: r.why };
            else next[f] = r.value;
          }
          const moved = fields.filter((f) => why[f] === undefined && next[f] !== held[f]);
          done.push(...fields.filter((f) => why[f] === undefined && next[f] === held[f]));
          for (const f of moved) {
            if (!(await send(writeOf(next, f, likes, fields.includes('mwstNo')), f))) continue;
            done.push(f);
            for (const l of likes) if (LEAD[l] === f) stuck.splice(stuck.indexOf(l), 1);
          }
          // Like a value that did not change here, or is stored already. One that was refused keeps its follower waiting.
          for (const l of [...stuck]) if (why[LEAD[l]] === undefined && (await send(followOf(l), l))) stuck.splice(stuck.indexOf(l), 1);
        }
        const after = kept > 0 ? await reload() : fresh;
        if (kept > 0) void readCompanies();
        change((was) => ({
          // A refused value stays, also where its page went before the answer came.
          typed: {
            ...Object.fromEntries(fields.filter((f) => why[f] !== undefined && values[f] !== undefined).map((f) => [f, values[f]])),
            ...Object.fromEntries(Object.entries(was.typed).filter(([f, v]) => !done.includes(f as FieldKey) || v !== (values[f as FieldKey] ?? v))),
          },
          like: was.like.filter((l) => !likes.includes(l) || stuck.includes(l)),
          refused: { ...Object.fromEntries(Object.entries(was.refused).filter(([f]) => !(fields.includes(f as FieldKey) || likes.includes(f as Follower)))), ...why },
        }));
        if (at.current !== workspaceId) return;
        const waits = Object.keys(why).length;
        if (kept > 0 && waits > 0) say(t('company.savedPart', { saved: kept, open: waits }));
        else if (kept > 1) say(t('company.savedMany', { count: kept }));
        else if (kept === 1 && last !== null) say(saved(last, after.kind === 'ready' ? valuesOf(after.profile, after.ebill ?? '') : null), last);
      });
    },
    // `queue` and `saved` only touch refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [change, reload, readCompanies, say, t, workspaceId, write],
  );

  const type = (field: FieldKey, value: string) => {
    if (isAddress(field)) return addresses.dispatch(workspaceId, { type: 'key', field, value });
    if (about.current === field) hush();
    return change((was) => ({ typed: { ...was.typed, [field]: value }, like: was.like.filter((l) => l !== field), refused: without(was.refused, field) }));
  };
  const leave = (field: FieldKey) => {
    if (typed[field] !== undefined && !withButton) void store([field], typed);
  };
  const choose = (field: FieldKey, value: string) => {
    type(field, value);
    if (!withButton && !isAddress(field)) void store([field], { ...typed, [field]: value });
  };
  const followLead = (field: Follower) => {
    if (!withButton) return void store([], {}, [field]);
    putBack(field);
    return change((was) => ({ like: [...was.like, field] }));
  };
  const putBack = (field: FieldKey) => {
    if (isAddress(field)) return addresses.dispatch(workspaceId, { type: 'back' });
    return change((was) => ({ typed: without(was.typed, field), refused: without(was.refused, field), like: was.like.filter((l) => l !== field) }));
  };

  // The address is finished once somebody goes on from it; with one button for all, only the button finishes it.
  const finish = useCallback(() => addresses.dispatch(workspaceId, { type: 'finish' }), [addresses, workspaceId]);
  const asBefore = useCallback(() => addresses.dispatch(workspaceId, { type: 'left' }), [addresses, workspaceId]);
  const byButton = useRef(withButton);
  byButton.current = withButton;
  useLeftAddress(waits(address), withButton ? asBefore : finish);
  // The page or the company goes: what was typed is finished for the company that was open.
  useEffect(
    () => () => {
      if (!byButton.current) finish();
      fieldStore.left(workspaceId);
    },
    [finish, fieldStore, workspaceId],
  );
  useEffect(() => {
    if (address.at !== 'rest' && about.current === 'address') hush();
  }, [address.at, hush]);
  useEffect(
    () =>
      addresses.hear((company, values) => {
        if (company !== at.current) return;
        void reload();
        if (values === null) return;
        void readCompanies();
        say(t('company.savedAddress', { address: wholeAddress(values, locale) }), 'address');
      }),
    [addresses, reload, readCompanies, say, t, locale],
  );

  const pending = Object.keys(typed).filter((f) => stored !== null && typed[f as FieldKey] !== stored[f as FieldKey]) as FieldKey[];
  const mine = drawn(address);
  const addressParts = address.at === 'unanswered' ? 1 : address.at !== 'draft' || mine === null ? 0 : ADDRESS_FIELDS.filter((f) => mine[f] !== known?.values[f]).length;
  const waiting = pending.length + like.length + addressParts;
  const saveAll = () => {
    if (waiting === 0 || busy) return;
    if (address.at === 'unanswered' || (address.at === 'draft' && address.judged)) addresses.dispatch(workspaceId, { type: 'again', of: address });
    else finish();
    if (pending.length + like.length === 0) return;
    setBusy(true);
    void store(pending, typed, like).finally(() => {
      setBusy(false);
      if (address.at === 'refused') say(t('company.addressLeftOut'));
    });
  };

  const channels = profile !== null && stored !== null ? channelsOf(profile, stored) : [];
  const gap = firstMissing(channels);
  // The line the page opens by itself is chosen once: a gap that closes meanwhile takes no line away from somebody who types.
  const [stuckField] = Object.keys(refused) as FieldKey[];
  const first: ChannelId = waits(address) ? 'documents' : stuckField !== undefined ? showing(channels, stuckField) : gap === null ? 'documents' : FIX[gap].channel;
  const shownOpen: ChannelId | null = open === undefined ? first : open;
  const ready = load.kind === 'ready';
  useLayoutEffect(() => {
    if (ready) setOpen((was) => (was === undefined ? first : was));
    // Only when the page is first drawn for this company.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, workspaceId]);
  // «Öffnen» on the line at the foot of another page, or of this one.
  const asked: FieldKey[] = [...(params.get('address') === null ? [] : (['street'] as const)), ...FIELDS.filter((f) => params.getAll('field').includes(f))];
  // The line that shows everything that waits; where there is none, the one of the first.
  const askedLine = asked[0] === undefined ? null : (channels.find((c) => asked.every((f) => ROW_OF[f].some((r) => c.rows.includes(r))))?.id ?? showing(channels, asked[0]));
  // The cursor goes to the first of it, unless a question or an answer below the address wants to be read.
  const askedRow = asked[0] === undefined || (asked[0] === 'street' && address.at !== 'draft') ? null : (channels.find((c) => c.id === askedLine)?.rows.find((r) => ROW_OF[asked[0] as FieldKey].includes(r)) ?? null);
  useEffect(() => {
    if (askedLine === null || !ready) return;
    setOpen(askedLine);
    setGoTo(askedRow);
    setParams((was) => {
      const q = new URLSearchParams(was);
      for (const k of ['address', 'field', 'tab']) q.delete(k);
      return q;
    }, { replace: true });
  }, [askedLine, askedRow, ready, setParams]);
  // A refused field is said on every line that shows it, so any of them in front is enough.
  const listInFront = tab === 'profile' && ready;
  useEffect(() => {
    fieldStore.front(listInFront ? workspaceId : null);
    return () => fieldStore.front(null);
  }, [fieldStore, listInFront, workspaceId]);
  const inFront = tab === 'profile' && ready && (channels.find((c) => c.id === shownOpen)?.rows.includes('street') ?? false);
  useEffect(() => {
    addresses.front(inFront ? workspaceId : null);
    return () => addresses.front(null);
  }, [addresses, inFront, workspaceId]);
  const companyName = profile?.name ?? '';
  useEffect(() => {
    if (companyName !== '') addresses.name(workspaceId, companyName);
  }, [addresses, workspaceId, companyName]);
  // A line that closes takes the address off the page, also where the press lands on its words and on no control.
  const openLine = (id: ChannelId | null) => {
    if (!withButton) finish();
    setOpen(id);
  };
  const fix = () => {
    if (gap === null) return;
    go('profile');
    openLine(FIX[gap].channel);
    setGoTo(FIX[gap].field);
  };

  const list = Array.isArray(companies) ? companies : [];
  const incomplete = list.filter(isIncomplete).length;
  const openCompany = (id: string) => {
    if (id !== workspaceId) navigate(`/w/${id}/setup`);
    else go('profile');
  };

  if (load.kind === 'denied')
    return (
      <section className="cprof">
        <PermissionDenied />
      </section>
    );

  const tabs = [
    { id: 'profile', label: t('company.tab.profile') },
    { id: 'companies', label: list.length > 0 ? t('company.tab.companiesCount', { count: list.length }) : t('company.tab.companies') },
    { id: 'changes', label: (profile?.changeCount ?? 0) > 0 ? t('company.tab.changesCount', { count: profile?.changeCount ?? 0 }) : t('company.tab.changes') },
  ];

  return (
    <section className="cprof" aria-labelledby="company-title">
      <SurfaceHeader
        title={t('company.title')}
        titleId="company-title"
        help={<SurfaceHelp surface="Setup" />}
        titleAside={
          <span className="cprof-aside">
            {tab !== 'companies' && list.length > 1 && (
              <Select
                className="cprof-company"
                value={workspaceId}
                ariaLabel={t('company.pick')}
                options={list.map((c) => ({ value: c.workspaceId, label: c.name }))}
                popMinWidth={240}
                onChange={openCompany}
              />
            )}
            {tab !== 'companies' && gap !== null && (
              <button type="button" className="cprof-chip cprof-chip--act" onClick={fix}>
                <AlertGlyph size={16} className="cprof-warn" />
                {t(`company.missing.${gap}`)}
              </button>
            )}
            {tab === 'companies' && incomplete > 0 && (
              <button type="button" className="cprof-chip cprof-chip--act" aria-pressed={only} onClick={() => setOnly((x) => !x)}>
                <AlertGlyph size={16} className="cprof-warn" />
                {t(incomplete === 1 ? 'company.incompleteOne' : 'company.incomplete', { count: incomplete })}
              </button>
            )}
            {!canManage && load.kind === 'ready' && (
              <Tooltip content={t('company.readOnlyWhy')} placement="bottom">
                <span className="cprof-chip" tabIndex={0}>
                  <LockGlyph size={16} />
                  {t('company.readOnly')}
                </span>
              </Tooltip>
            )}
          </span>
        }
        actions={
          <>
            {tab === 'companies' && <HeadSearch value={query} onChange={setQuery} label={t('company.search')} />}
            {tab === 'companies' && (
              <button type="button" className="btn btn--secondary" onClick={() => navigate('/setup?new=1')}>
                {t('company.newCompany')}
              </button>
            )}
            {tab === 'profile' && withButton && canManage && (
              <button type="button" className="btn btn--primary" disabled={waiting === 0 || busy} onClick={saveAll}>
                {waiting === 0 ? t('company.save') : t('company.saveCount', { count: waiting })}
              </button>
            )}
            <PageViewMenu keys={['setup.profile_saving']} allHref="/settings/firma" words={{ all: t('company.gearAll') }} fit />
          </>
        }
      />
      <Tabs tabs={tabs} activeId={tab} onChange={(id) => go(id as TabId)} label={t('company.title')}>
        {load.kind === 'error' && tab !== 'companies' ? (
          <ErrorBanner error={load.error} context="read" onRetry={() => void reload()} />
        ) : tab === 'companies' ? (
          <Companies rows={companies} current={workspaceId} query={query} only={only} phone={phone} onRetry={() => void readCompanies()} onOpen={openCompany} />
        ) : tab === 'changes' ? (
          <Changes rows={load.kind === 'ready' ? load.changes : null} phone={phone} />
        ) : (
          <Channels
            channels={channels}
            loading={load.kind === 'loading'}
            profile={profile ?? {}}
            stored={stored ?? valuesOf({}, '')}
            typed={typed}
            like={like}
            refused={refused}
            ebillReadable={load.kind === 'ready' && load.ebill !== null}
            readOnly={!canManage}
            phone={phone}
            open={load.kind === 'ready' ? shownOpen : null}
            onOpen={openLine}
            goTo={goTo}
            onArrived={() => setGoTo(null)}
            onType={type}
            onLeave={leave}
            onChoose={choose}
            onPutBack={putBack}
            address={address}
            byButton={withButton}
            onAddress={(event) => addresses.dispatch(workspaceId, event)}
            onFollowName={() => followLead('creditorName')}
            onFollowUid={() => followLead('mwstNo')}
            onVatSet={() => void queue(async () => { await reload(); say(t('company.vatSet')); })}
          />
        )}
      </Tabs>
      {saidLine}
    </section>
  );
}
