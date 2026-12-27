/**
 * Two addresses of one company, both whole: the one in the books and the one typed here. Somebody else stored theirs
 * meanwhile, and nothing goes on until one of the two is chosen. The same on the profile, in the setup step and in the
 * dialog that issues an invoice, so nobody has to choose against an address that stands nowhere.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react';

import { useMemberNames } from '../../../lib/useMemberNames';
import { AlertGlyph } from '../../../components/states/glyphs';
import { useI18n } from '../../../i18n';
import { formatInstant } from '../../../lib/instant';
import type { AddressValues, Book } from './addressDraft';
import { countryName } from './countries';
import { SettledButton } from './SettledButton';
import './profile.css';

/** The whole address on one line, the country included. */
export function wholeAddress(a: AddressValues, locale: string): string {
  const parts = [[a.street, a.buildingNo], [a.zip, a.town], [a.country === '' ? '' : countryName(a.country, locale)]];
  return parts.map((part) => part.map((p) => p.trim()).filter(Boolean).join(' ')).filter(Boolean).join(', ');
}

/** What is said below the address, in view as soon as it is said: under a phone's keyboard or its row of buttons nobody would see it. */
export function InView({ className, children }: { className: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    box.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <div ref={box} className={className}>
      {children}
    </div>
  );
}

export function AddressPair({ book, mine, since, busy = false, says = null, onMine, onTheirs }: { book: Book; mine: AddressValues; since: number; busy?: boolean; says?: ReactNode; onMine: () => void; onTheirs: () => void }) {
  const { t, locale } = useI18n();
  const { resolve } = useMemberNames();
  const { by, at } = book;
  const who = (actor: string): string => (actor === 'studio' || actor === 'agent' ? t(`company.address.by.${actor}`) : t('company.address.by.member', { who: resolve(actor).label }));
  return (
    <InView className="cprof-why cprof-choose">
      <span role="alert" className="cprof-said">
        <AlertGlyph size={16} className="cprof-warn" />
        <span>{by === null || at === null ? t('company.address.meanwhile') : t('company.address.meanwhileBy', { who: who(by), at: formatInstant(at) })}</span>
      </span>
      <dl className="cprof-pair">
        <div>
          <dt>{t('company.address.book')}</dt>
          <dd>{wholeAddress(book.values, locale) || t('company.empty')}</dd>
        </div>
        <div>
          <dt>{t('company.address.mine')}</dt>
          <dd>{wholeAddress(mine, locale)}</dd>
        </div>
      </dl>
      {says}
      <SettledButton since={since} disabled={busy} className="btn btn--secondary btn--sm" onPress={onMine}>
        {t('company.address.takeMine')}
      </SettledButton>
      <SettledButton since={since} disabled={busy} className="btn btn--secondary btn--sm" onPress={onTheirs}>
        {t('company.address.leaveTheirs')}
      </SettledButton>
    </InView>
  );
}
