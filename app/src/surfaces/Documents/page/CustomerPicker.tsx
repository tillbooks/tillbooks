/** Kunde: search the customers, or make one from the name just typed, without leaving the page (P7). */
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';

import { FloatingCard } from '../../../components/FloatingCard';
import { ChevronDownGlyph, VOCABULARY } from '../../../components/icons';
import { useI18n } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { InvoiceContact } from '../invoice';
import { idemKey } from '../model';
import { missingOwnFieldNames } from '../../Customization/ownFieldParts';
import type { Book } from './useBook';

const SHOWN = 8;
const AddGlyph = VOCABULARY.add.glyph;

export interface CustomerPickerProps {
  workspaceId: string;
  book: Book;
  value: string | null;
  onPick: (contactId: string, name: string) => void;
  during: <T>(work: Promise<T>) => Promise<T>;
  /** A new customer takes its turn with the press, not with the answer: false once something else was chosen since. */
  turn: () => () => boolean;
  disabled: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
}

export function CustomerPicker({ workspaceId, book, value, onPick, during, turn, disabled, open, onOpen }: CustomerPickerProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const mayCreate = useCan(CAP.manageMasterData);
  const listId = useId();
  const button = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);
  /** The compulsory own fields a customer needs first (`customization.required_missing` on stop): this card cannot ask for them. */
  const [needs, setNeeds] = useState<string | null>(null);
  const now = useRef({ open, name: '' });
  /** One key per name: the same press again after a lost answer makes no second customer. */
  const making = useRef<{ name: string; key: string } | null>(null);
  const chosen = book.contacts.find((c) => c.id === value);
  const name = query.trim();
  now.current = { open, name };
  const q = name.toLowerCase();
  const hits = book.contacts.filter((c) => q === '' || c.name.toLowerCase().includes(q)).slice(0, SHOWN);
  const offerNew = mayCreate && name !== '' && !book.contacts.some((c) => c.name.toLowerCase() === q);
  const count = hits.length + (offerNew ? 1 : 0);

  const close = (back: boolean) => {
    onOpen(false);
    setQuery('');
    setActive(0);
    setFailed(false);
    setNeeds(null);
    if (back) button.current?.focus();
  };
  const create = async () => {
    if (creating) return;
    const mine = turn();
    setCreating(true);
    setFailed(false);
    setNeeds(null);
    if (making.current?.name !== name) making.current = { name, key: idemKey('contact-create') };
    const { body } = await client.call('create_contact', { workspaceId, partyRole: 'customer', name, idempotencyKey: making.current.key });
    setCreating(false);
    const made = isErr(body) ? undefined : (body.contact as InvoiceContact | undefined);
    if (made === undefined || typeof made.id !== 'string') {
      // Something else was chosen since, or is just being looked for.
      if (!mine() || (now.current.open && now.current.name !== name)) return;
      // Also when the person has gone on meanwhile: the name comes back with what happened to it, and takes no cursor.
      onOpen(true);
      setQuery(name);
      setNeeds(isErr(body) ? missingOwnFieldNames(body, locale) : null);
      setFailed(true);
      return;
    }
    making.current = null;
    book.addContact(made);
    if (!mine()) return;
    onPick(made.id, made.name ?? name);
    // The card may be closed by now, or another name stands in it: the cursor stays where the person is.
    if (now.current.open && now.current.name === name) close(card.current?.contains(document.activeElement) === true);
  };
  const choose = (index: number) => {
    const hit = hits[index];
    if (hit !== undefined) {
      onPick(hit.id, hit.name);
      close(true);
    } else if (offerNew) void during(create());
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.min(Math.max(a + (e.key === 'ArrowDown' ? 1 : -1), 0), Math.max(count - 1, 0)));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className="beleg-f"
        data-field="customer"
        aria-label={`${t('document.editor.customer')}: ${chosen?.name ?? t('document.editor.pickCustomer')}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close(false) : onOpen(true))}
      >
        <span className={chosen === undefined ? 'beleg-v is-empty' : 'beleg-v'}>{chosen?.name ?? t('document.editor.pickCustomer')}</span>
        <ChevronDownGlyph size={16} />
      </button>
      <FloatingCard
        open={open}
        anchorRef={button}
        cardRef={card}
        align="start"
        follow
        matchWidth
        estimate={280}
        onDismiss={() => close(false)}
        onLeave={(by) => close(by === 'escape')}
        className="beleg-pop beleg-pick"
        onBlur={(e) => {
          if (e.relatedTarget !== null && !card.current?.contains(e.relatedTarget) && e.relatedTarget !== button.current) close(false);
        }}
      >
        <input
          className="beleg-f"
          type="text"
          role="combobox"
          aria-expanded={count > 0}
          aria-controls={listId}
          aria-activedescendant={count > 0 ? `${listId}-${active}` : undefined}
          aria-label={t('beleg.customer.search')}
          placeholder={t(mayCreate ? 'beleg.customer.searchOrNew' : 'beleg.customer.search')}
          autoFocus={!failed}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={keys}
        />
        <ul id={listId} role="listbox" aria-label={t('document.editor.customer')}>
          {hits.map((c, i) => (
            <li key={c.id} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={i === active ? 'is-active' : undefined} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => choose(i)}>
              <span>{c.name}</span>
              <span className="beleg-dim">{c.address?.city ?? ''}</span>
            </li>
          ))}
          {offerNew && (
            <li id={`${listId}-${hits.length}`} role="option" aria-selected={active === hits.length} aria-disabled={creating} className={active === hits.length ? 'is-active' : undefined} onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(hits.length)} onClick={() => choose(hits.length)}>
              <span>
                <AddGlyph size={16} /> {t('beleg.customer.create', { name })}
              </span>
            </li>
          )}
        </ul>
        {count === 0 && (
          <p className="beleg-dim beleg-none">
            {t(book.contacts.length === 0 ? 'beleg.customer.none' : 'beleg.customer.noHit')} {!mayCreate && <Link to="/contacts">{t('document.editor.toContacts')}</Link>}
          </p>
        )}
        {failed && (
          <p className="beleg-bad" role="alert">
            {needs === null ? t('document.editor.customerCreateFailed') : t('document.editor.customerNeedsFields', { fields: needs })}
          </p>
        )}
      </FloatingCard>
    </>
  );
}
