/** The tab «Profil»: one line per place the company shows up, and below the open one its fields. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { DataTable } from '../../../components/DataTable';
import { IconButton } from '../../../components/IconButton';
import { Select } from '../../../components/Select';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { TermsField } from '../../../components/TermsField';
import { Tooltip } from '../../../components/Tooltip';
import { VOCABULARY } from '../../../components/icons';
import { AlertGlyph, CheckGlyph, LockGlyph } from '../../../components/states/glyphs';
import { refusalText } from '../../../components/states';
import { PageExplain } from '../../../components/PageExplain';
import { formatDate, formatMoney, useI18n, useT } from '../../../i18n';
import contract from '../creditor-error-contract.json';
import {
  LEAD, LEGAL_FORMS, ROW_OF, isQrIban, nameFollows, read, registered, shown, termsOf, termsValue, vatNoFollows,
  type Channel, type ChannelId, type FieldKey, type Follower, type Profile, type RowKey, type Values,
} from './model';
import { drawn, type AddressEvent, type AddressField, type AddressState, type Word } from './addressDraft';
import { SettledButton } from './SettledButton';
import { AddressPair, InView, wholeAddress } from './AddressPair';
import { countries, countryName } from './countries';
import type { Refusal, Refused } from './ProfilePage';
import { VatChoice } from './VatChoice';

const PARTNERS = 'https://www.ebill.ch/en/home/business/network-partners-at-a-glance.html';
const LinkGlyph = VOCABULARY.link.glyph;
/** February has 28 days here: a fiscal year starts on a day every year has. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
/** The engine's answers with words of their own: the payment block's from the shared contract, and those of the other fields. */
const OWN_WORDS: Record<string, string> = {
  ...contract.codes,
  invalid_uid: 'company.err.invalidUid',
  invalid_mwst_no: 'company.err.invalidMwstNo',
  invalid_legal_form: 'company.err.invalidLegalForm',
  invalid_payment_terms_days: 'company.err.invalidPaymentTermsDays',
  invalid_payment_terms_rule: 'company.err.invalidPaymentTermsDays',
  needs_empty_ledger: 'company.err.needsEmptyLedger',
  invalid_currency: 'company.err.invalidCurrency',
};

/** What a person does with an address as a whole. */
export type AddressAct = Extract<AddressEvent, { type: 'finish' }> | { type: 'again' | 'mine' | 'theirs'; of: AddressState };

export interface ChannelsProps {
  channels: Channel[];
  loading: boolean;
  profile: Profile;
  stored: Values;
  typed: Partial<Values>;
  /** What is to be like the company name or the UID once «Speichern» runs. */
  like: readonly Follower[];
  refused: Refused;
  /** Where the address stands: as stored, being typed, on its way, refused. */
  address: AddressState;
  ebillReadable: boolean;
  readOnly: boolean;
  phone: boolean;
  open: ChannelId | null;
  onOpen: (id: ChannelId | null) => void;
  /** A field to put the caret in, once its line is open. */
  goTo: string | null;
  onArrived: () => void;
  onType: (field: FieldKey, value: string) => void;
  onLeave: (field: FieldKey) => void;
  onAddress: (event: AddressAct) => void;
  /** One «Speichern» for all: Enter in the address stores nothing. */
  byButton: boolean;
  onChoose: (field: FieldKey, value: string) => void;
  onPutBack: (field: FieldKey) => void;
  onFollowName: () => void;
  onFollowUid: () => void;
  onVatSet: () => void;
}

export function Channels(props: ChannelsProps) {
  const t = useT();
  const { channels, loading, phone, open, onOpen, goTo, onArrived, address } = props;
  // On its way is no word yet; everything else that is not stored is said, on every line that shows it.
  const addressWaits = address.at !== 'rest' && address.at !== 'sending';
  const stuck = Object.keys(props.refused).join();
  const unsaved = useMemo<readonly RowKey[]>(() => [...(addressWaits ? (['street'] as const) : []), ...(stuck === '' ? [] : (stuck.split(',') as FieldKey[])).flatMap((f) => ROW_OF[f])], [addressWaits, stuck]);
  const waiting = address.at !== 'rest' || stuck !== '';
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (goTo === null) return;
    const field = box.current?.querySelector<HTMLElement>(`[data-row="${goTo}"] input, [data-row="${goTo}"] button`);
    if (field == null) return;
    field.focus();
    onArrived();
  }, [goTo, open, onArrived]);

  const [unfiltered, setUnfiltered] = useState(false);
  const list = useTableList<Channel>({ id: 'company-channels', name: t('company.tab.profile'), columns: useChannelColumns(phone, unsaved), rows: channels, rowKey: channelKey, loads: 'all', sortOnly: phone || unfiltered });
  // While something waits no filter takes the open line away; without such a filter the heads stay as they are.
  const hidden = open !== null && !loading && !list.rows.some((c) => c.id === open);
  useEffect(() => {
    if (!waiting) setUnfiltered(false);
    else if (hidden) setUnfiltered(true);
  }, [waiting, hidden]);

  return (
    <div ref={box} className="cprof-list">
      <DataTable<Channel>
        list={list}
        caption={t('company.tab.profile')}
        loading={loading}
        skeletonRows={7}
        expand={{
          label: (c) => t(`company.channel.${c.id}`),
          openKey: open,
          onOpenChange: (id) => onOpen(id as ChannelId | null),
          render: (c) => <Fields {...props} channel={c} />,
        }}
      />
    </div>
  );
}

const channelKey = (c: Channel): string => c.id;

function useChannelColumns(phone: boolean, unsaved: readonly RowKey[]): TableColumn<Channel>[] {
  const t = useT();
  return useMemo(() => {
    const name = (c: Channel) => t(`company.channel.${c.id}`);
    // The address is one word here, so what follows it is not cut.
    const shows = (c: Channel) => c.rows.filter((r) => r !== 'zip' && r !== 'country').map((r) => t(r === 'street' ? 'company.field.address' : `company.row.${r}`)).join(', ');
    const waits = (c: Channel) => c.rows.some((r) => unsaved.includes(r));
    // Filter and order go by what is stored: a line must not leave or move while somebody types in it.
    const stored = (c: Channel) => (c.missing !== null ? t(`company.missing.${c.missing}`) : t(`company.state.${c.quiet ?? 'ready'}`));
    const stateCell = (c: Channel) => {
      const as = waits(c) ? 'unsaved' : c.missing !== null ? 'missing' : (c.quiet ?? 'ready');
      return (
        <span className={`cprof-state${as !== 'unsaved' && as !== 'missing' && as !== 'ready' ? ' is-quiet' : ''}`} data-state={as}>
          {as === 'unsaved' || as === 'missing' ? <AlertGlyph size={16} className="cprof-warn" /> : as === 'ready' ? <CheckGlyph size={16} /> : null}
          {as === 'unsaved' ? t('company.state.unsaved') : stored(c)}
        </span>
      );
    };
    const who: TableColumn<Channel> = { key: 'who', header: t('company.col.who'), name: true, value: name, render: (c) => <span className="cprof-name">{name(c)}</span> };
    if (phone)
      return [
        {
          ...who,
          render: (c) => (
            <span className="cprof-two">
              <span className="cprof-name">{name(c)}</span>
              {stateCell(c)}
            </span>
          ),
        },
      ];
    return [
      who,
      { key: 'shows', header: t('company.col.shows'), value: shows, fill: '8rem', render: (c) => <span className="cprof-cut cprof-dim" title={shows(c)}>{shows(c)}</span> },
      { key: 'state', header: t('company.col.state'), kind: 'status', value: stored, render: stateCell },
    ];
  }, [t, phone, unsaved]);
}

/** The rows of the address: going from one to another is no going on (`useLeftAddress.ts`). */
const ADDRESS_ROWS: readonly RowKey[] = ['street', 'zip', 'country'];

function Fields({ channel, ...p }: ChannelsProps & { channel: Channel }) {
  const { rows } = channel;
  // One address stands in one column: a half that would cut it ends before it.
  const middle = Math.ceil(rows.length / 2);
  const cut = middle < rows.length && ADDRESS_ROWS.includes(rows[middle - 1] as RowKey) && ADDRESS_ROWS.includes(rows[middle] as RowKey);
  const half = cut ? rows.indexOf('street') : middle;
  // What is said of the address stands under its last row.
  const foot: RowKey = rows.includes('country') ? 'country' : 'zip';
  return (
    <div className="cprof-fields" data-channel={channel.id}>
      <div>{rows.slice(0, half).map((r) => <Row key={r} row={r} foot={r === foot} {...p} />)}</div>
      <div>{rows.slice(half).map((r) => <Row key={r} row={r} foot={r === foot} {...p} />)}</div>
    </div>
  );
}

type RowProps = Omit<ChannelsProps, 'channels' | 'loading' | 'open' | 'onOpen' | 'goTo' | 'onArrived' | 'phone'> & { row: RowKey; foot: boolean };

function Row({ row, foot, ...p }: RowProps) {
  const t = useT();
  const { locale } = useI18n();
  const labelId = useId();
  const { profile, stored, typed, like, refused, readOnly } = p;
  /** What a value that waits to be like another one will be, as far as that one can be read. */
  const willBe = (field: Follower): string | undefined => {
    if (!like.includes(field)) return undefined;
    const lead = read(LEAD[field], typed[LEAD[field]] ?? stored[LEAD[field]]);
    return 'why' in lead ? '' : field === 'mwstNo' && lead.value !== '' ? `${lead.value} MWST` : lead.value;
  };

  const ownValue = ({ type, value }: NonNullable<Profile['customFields']>[number]): string => {
    if (typeof value === 'boolean') return t(value ? 'dataTable.yes' : 'dataTable.no');
    if (type === 'money') return formatMoney(Number(value), profile.baseCurrency ?? 'CHF');
    if (type === 'date') return formatDate(String(value));
    return Array.isArray(value) ? value.join(', ') : String(value);
  };

  const wordsOf = (r: Refusal): string => {
    if (!('why' in r)) return OWN_WORDS[r.error.error] !== undefined
      ? t(r.error.reason === 'check_digit' ? 'company.err.uidDigit' : (OWN_WORDS[r.error.error] as string))
      : refusalText(t, r.error);
    return t(`company.why.${r.why}`);
  };
  const { address } = p;
  const typedAddress = drawn(address);
  /** A field's value on the page: an address is drawn from its own state. */
  const typedOf = (field: FieldKey): string | undefined => (typedAddress !== null && address.at !== 'rest' && field in typedAddress ? typedAddress[field as AddressField] : typed[field]);
  const word: Word | null = address.at === 'draft' || address.at === 'refused' ? address.word : null;
  const wordText = (w: Word): string =>
    'said' in w
      ? wordsOf({ error: { ...w.said, ok: false } })
      : 'why' in w
        ? `${t(`company.field.${w.field}`)}: ${t(`company.why.${w.why}`)}`
        : t('company.why.addressIncomplete', { parts: w.missing.map((f) => t(`company.field.${f}`)).join(', ') });
  const why = (field: FieldKey): ReactNode => {
    const r = refused[field];
    if (r === undefined) return null;
    return (
      <span className="cprof-why" role="alert" id={`${labelId}-${field}`}>
        <span className="cprof-said">
          <AlertGlyph size={16} className="cprof-bad" />
          <span>{wordsOf(r)}</span>
        </span>
        {stored[field] !== '' && (
          <SettledButton className="btn btn--ghost btn--sm" onPress={() => p.onPutBack(field)}>
            {/* A number breaks nowhere. */}
            {t('company.backTo', { value: field === 'iban' ? shown(t, field, stored[field]).replace(/ /g, '\u00a0') : shown(t, field, stored[field]) })}
          </SettledButton>
        )}
      </span>
    );
  };
  /** What becomes of the address, under its last row in every line that shows it; nothing while it is only typed or on its way. */
  const addressSays = (): ReactNode => {
    if (!foot || readOnly || address.at === 'rest' || address.at === 'sending' || (address.at === 'draft' && word === null)) return null;
    // Red only for a refusal: a part that is missing or an answer that did not come is amber, as in the list above.
    const failed = word !== null && !('missing' in word);
    const said = (body: string) => (
      <span role="alert" className="cprof-said">
        <AlertGlyph size={16} className={failed ? 'cprof-bad' : 'cprof-warn'} />
        <span>{body}</span>
      </span>
    );
    if (address.at === 'refused') {
      return (
        <AddressPair
          book={address.book}
          mine={address.mine}
          since={address.since}
          says={word === null ? null : said(wordText(word))}
          onMine={() => p.onAddress({ type: 'mine', of: address })}
          onTheirs={() => p.onAddress({ type: 'theirs', of: address })}
        />
      );
    }
    const back = wholeAddress({ street: stored.street, buildingNo: stored.buildingNo, zip: stored.zip, town: stored.town, country: stored.street === '' ? '' : stored.country }, locale);
    const again = address.at === 'unanswered' || (word !== null && 'said' in word);
    return (
      // A new word is a new answer: it comes into view as the first one did.
      <InView key={address.at === 'unanswered' ? '' : wordText(word as Word)} className="cprof-why">
        {said(address.at === 'unanswered' ? t('company.address.unanswered') : wordText(word as Word))}
        {again && (
          <SettledButton since={address.at === 'unanswered' ? address.since : 0} className="btn btn--secondary btn--sm" onPress={() => p.onAddress({ type: 'again', of: address })}>
            {t('company.address.again')}
          </SettledButton>
        )}
        <SettledButton className="btn btn--ghost btn--sm" onPress={() => p.onPutBack('street')}>
          {back === '' ? t('company.discard') : t('company.backTo', { value: back })}
        </SettledButton>
      </InView>
    );
  };
  const text = (value: string, dim = false) => <span className={`cprof-fact${dim ? ' cprof-dim' : ''}`}>{value}</span>;
  const input = (field: FieldKey, opts: { size?: 'small' | 'long'; placeholder?: string; shows?: string } = {}): ReactNode => {
    const value = typedOf(field) ?? opts.shows ?? shown(t, field, stored[field]);
    if (readOnly) return value === '' ? text(t('company.empty'), true) : text(value);
    const isPart = typedAddress !== null && field in typedAddress;
    const bad = refused[field] !== undefined || (word !== null && ('missing' in word ? (word.missing as string[]).includes(field) : 'why' in word && word.field === field));
    return (
      <input
        type="text"
        className={`field${opts.size === undefined ? '' : ` cprof-${opts.size}`}`}
        data-field={field}
        value={value}
        aria-label={t(`company.field.${field}`)}
        aria-invalid={bad || undefined}
        aria-describedby={refused[field] === undefined ? undefined : `${labelId}-${field}`}
        placeholder={opts.placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => p.onType(field, e.target.value)}
        onBlur={() => p.onLeave(field)}
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) (isPart ? () => !p.byButton && p.onAddress({ type: 'finish' }) : () => p.onLeave(field))();
          else if (e.key === 'Escape' && ((isPart ? address.at !== 'rest' : typed[field] !== undefined) || like.includes(field as Follower))) {
            e.stopPropagation();
            p.onPutBack(field);
          }
        }}
      />
    );
  };
  const line = (body: ReactNode, below: ReactNode = null) => (
    <div className="cprof-row" data-row={row} {...(ADDRESS_ROWS.includes(row) ? { 'data-address': '' } : {})} role="group" aria-labelledby={labelId}>
      <span className="cprof-key" id={labelId}>
        {row === 'iban' && refused.iban === undefined && isQrIban(typed.iban ?? stored.iban) ? 'QR-IBAN' : t(`company.row.${row}`)}
      </span>
      <div className="cprof-value">{body}</div>
      {below}
    </div>
  );
  /** `takes`: what the field would say then. */
  const follow = (follows: boolean, whyFollow: string, back: string, takes: string, act: () => void): ReactNode =>
    readOnly ? null : follows ? (
      <Tooltip content={whyFollow} placement="bottom">
        <span className="cprof-mark" tabIndex={0} role="img" aria-label={whyFollow}>
          <LinkGlyph size={16} />
        </span>
      </Tooltip>
    ) : (
      <IconButton icon="link" small name={back} context={takes} onClick={act} />
    );
  const locked = (value: string): ReactNode => (
    <>
      {text(value)}
      <Tooltip content={t('company.lockedShort')} placement="bottom">
        <span className="cprof-mark" tabIndex={0} role="img" aria-label={t('company.lockedShort')}>
          <LockGlyph size={16} />
        </span>
      </Tooltip>
    </>
  );

  switch (row) {
    case 'name':
      return line(input('name'), why('name'));
    case 'invoiceName':
      return line(
        <>
          {input('creditorName', { shows: willBe('creditorName') ?? (stored.creditorName === '' ? stored.name : undefined) })}
          {typed.creditorName === undefined && (like.includes('creditorName') || nameFollows(profile, stored) || stored.creditorName !== (typed.name ?? stored.name)) && follow(like.includes('creditorName') || nameFollows(profile, stored), t('company.followsName'), t('company.likeName'), typed.name ?? stored.name, p.onFollowName)}
        </>,
        why('creditorName'),
      );
    case 'street':
      return line(readOnly ? text([stored.street, stored.buildingNo].filter(Boolean).join(' ') || t('company.empty'), stored.street === '') : <>{input('street')}{input('buildingNo', { size: 'small' })}</>, null);
    case 'zip':
      return line(readOnly ? text([stored.zip, stored.town].filter(Boolean).join(' ') || t('company.empty'), stored.zip === '') : <>{input('zip', { size: 'small' })}{input('town')}</>, addressSays());
    case 'country': {
      const value = typedOf('country') ?? (stored.country === '' ? 'CH' : stored.country);
      return line(
        readOnly ? text(countryName(value, locale)) : (
          <Select value={value} ariaLabel={t('company.field.country')} options={countries(value, locale)} onChange={(v) => p.onChoose('country', v)} />
        ),
        addressSays(),
      );
    }
    case 'uid':
      return line(input('uid', { placeholder: 'CHE-000.000.000' }), why('uid'));
    case 'mwstNo': {
      if (!registered(profile) && stored.mwstNo === '') return line(text(t(profile.vatMethod == null ? 'company.state.off' : 'company.notLiable'), true));
      return line(
        <>
          {input('mwstNo', { placeholder: 'CHE-000.000.000 MWST', shows: willBe('mwstNo') })}
          {typed.mwstNo === undefined && (typed.uid ?? stored.uid) !== '' && follow(like.includes('mwstNo') || vatNoFollows(stored), t('company.followsUid'), t('company.likeUid'), typed.uid ?? stored.uid, p.onFollowUid)}
        </>,
        why('mwstNo'),
      );
    }
    case 'terms': {
      const field = 'defaultPaymentTermsDays';
      return line(
        <>
          {readOnly ? (
            input(field)
          ) : (
            <TermsField
              {...termsOf(typed[field] ?? stored[field])}
              ariaLabel={t(`company.field.${field}`)}
              placeholder={t('company.terms.placeholder')}
              aria-invalid={refused[field] !== undefined || undefined}
              aria-describedby={refused[field] === undefined ? undefined : `${labelId}-${field}`}
              onChange={(days, rule) => p.onChoose(field, termsValue(days, rule))}
            />
          )}
          <PageExplain of="companyTerms" name={t('company.infoLabel', { topic: t('company.row.terms') })} />
        </>,
        why(field),
      );
    }
    case 'iban':
      return line(
        <>
          {input('iban', { size: 'long', placeholder: 'CH00 0000 0000 0000 0000 0' })}
          <PageExplain of="companyIban" name={t('company.ibanHelp')} />
        </>,
        why('iban'),
      );
    case 'billerPid':
      return line(
        p.ebillReadable ? (
          <>
            {input('billerPid', { placeholder: '41000000000000000' })}
            <PageExplain of="ebillSignUp" name={t('company.infoLabel', { topic: t('company.row.billerPid') })} />
          </>
        ) : (
          text(t('company.noRight'), true)
        ),
        why('billerPid'),
      );
    case 'transfer':
      return line(
        <>
          {text(t('ebillConfig.connectorAbsent'), true)}
          <IconButton icon="info" small name={t('company.infoLabel', { topic: t('ebillConfig.connectorTopic') })} context={t('ebillConfig.connectorAbsentDetail')} />
          <a className="btn btn--ghost btn--sm" href={PARTNERS} target="_blank" rel="noopener noreferrer">
            {t('ebillConfig.partnerListLink')}
          </a>
        </>,
      );
    case 'vatMethod':
      return profile.vatMethod == null ? (
        <VatChoice labelId={labelId} onSet={p.onVatSet} />
      ) : (
        line(
          <>
            {text([t(`company.vatMethod.${profile.vatMethod}`), ...(registered(profile) && profile.vatAccounting != null ? [t(`company.vatTiming.${profile.vatAccounting}`)] : [])].join(', '))}
            <Link className="cprof-link cprof-nowrap" to="/vat">
              {t('company.firstHour.vatChange')}
            </Link>
          </>,
        )
      );
    case 'legalForm':
      return line(
        readOnly ? text(LEGAL_FORMS.includes(stored.legalForm as never) ? t(`company.legalForm.${stored.legalForm}`) : t('company.empty')) : (
          <Select value={typed.legalForm ?? stored.legalForm} ariaLabel={t('company.field.legalForm')} placeholder={t('company.choose')} options={LEGAL_FORMS.map((f) => ({ value: f, label: t(`company.legalForm.${f}`) }))} onChange={(v) => p.onChoose('legalForm', v)} />
        ),
        why('legalForm'),
      );
    case 'baseCurrency':
      return line(profile.ledgerLocked === true ? locked(stored.baseCurrency) : input('baseCurrency', { size: 'small' }), why('baseCurrency'));
    case 'fiscalYearStart': {
      const [month = 1, day = 1] = (typed.fiscalYearStart ?? stored.fiscalYearStart).split('-').map(Number);
      const monthName = (m: number) => new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2001, m - 1, 1)));
      const said = `${day}. ${monthName(month)}`;
      const pick = (m: number, d: number) => p.onChoose('fiscalYearStart', `${String(m).padStart(2, '0')}-${String(Math.min(d, DAYS_IN_MONTH[m - 1] ?? 28)).padStart(2, '0')}`);
      return line(
        profile.ledgerLocked === true ? locked(said) : readOnly ? text(said) : (
          <>
            <Select className="cprof-small" value={String(day)} ariaLabel={t('company.fiscalYearStartDay')} options={Array.from({ length: DAYS_IN_MONTH[month - 1] ?? 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} onChange={(v) => pick(month, Number(v))} />
            <Select value={String(month)} ariaLabel={t('company.fiscalYearStartMonth')} options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: monthName(i + 1) }))} onChange={(v) => pick(Number(v), day)} />
          </>
        ),
        why('fiscalYearStart'),
      );
    }
    case 'custom':
      return (
        <>
          {(profile.customFields ?? []).map((f) => (
            <div className="cprof-row" key={f.key}>
              <span className="cprof-key">{f.labelI18n[locale] ?? f.labelI18n['de-CH'] ?? f.key}</span>
              <div className="cprof-value">{text(ownValue(f))}</div>
            </div>
          ))}
        </>
      );
    default:
      return null;
  }
}
