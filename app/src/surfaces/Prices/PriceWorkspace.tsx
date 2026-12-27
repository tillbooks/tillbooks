/**
 * THE PAGE «PREISE», view «Preisauskunft» (D324, slice V1): one question as a sentence, its price large beside it, every step to it as a
 * staircase, and three boxes: when it changes, what others pay, what more costs. The page asks and shows; it works out no
 * price and changes none. What each part does and which verb gives each figure stands in `docs/ux/preisauskunft-frame.md`.
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { itemHref } from '../../lib/addresses';
import { bookToday } from '../../lib/bookDay';
import { IconButton } from '../../components/IconButton';
import { ClockGlyph, FileGlyph, ListGlyph, VOCABULARY } from '../../components/icons';
import { PriceStairs } from '../../components/PriceStairs';
import { EmptyState, ErrorBanner, hasMessage, PermissionDenied, Skeleton } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { BoxBoard, type BoxRoom, type BoxSpec } from '../../components/workspace/BoxBoard';
import { DockedPanel, usePanel, Workspace } from '../../components/workspace/DockedPanel';
import { FieldDrawer, FieldFlying, useFieldHand } from '../../components/workspace/fields';
import { useWorkspace } from '../../components/workspace/useWorkspace';
import { ViewsMenu } from '../../components/workspace/ViewsMenu';
import { formatMoney, useI18n } from '../../i18n';
import { type Item } from '../Items/model';
import { hasPrice, per, unitWord } from '../Items/page/itemFields';
import { rows, useRead } from '../Items/page/useRead';
import { headOf, Many, Others, When } from './boxes';
import { PAGE } from './catalogue';
import type { Facts } from './facts';
import { addressOf, questionOf, type Question } from './question';
import { Sentence } from './Sentence';
import { usePrice } from './usePrice';
import { losersOf, stairsOf } from './words';
import './prices.css';

interface Customer {
  id: string;
  name: string;
  partyRole?: string;
  segments?: string[];
  archived?: boolean;
}

const itemsOf = (body: Record<string, unknown>): Item[] => rows<Item>(body.items).filter((i) => i.archived !== true);
const customersOf = (body: Record<string, unknown>): Customer[] => rows<Customer>(body.contacts).filter((c) => c.archived !== true && c.partyRole !== 'vendor');
const NO_CUSTOMERS: Customer[] = [];
const Trend = VOCABULARY.trend.glyph;

const ICON: Record<string, ReactNode> = {
  treppe: <Trend size={16} />,
  wann: <ClockGlyph size={16} />,
  andere: <ListGlyph size={16} />,
  mehr: <FileGlyph size={16} />,
};

/** The page before its first answer, in its own shape: the staircase, then the boxes. */
const Shape = () => (
  <div className="prices-shape">
    <Skeleton rows={1} width="100%" height={320} labelKey="prices.loading" />
    <Skeleton rows={3} columns={3} height={120} labelKey="prices.loading" />
  </div>
);

export function PriceWorkspace({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useSearchParams();
  const items = useRead('list_items', { workspaceId }, itemsOf);
  const contacts = useRead('list_contacts', { workspaceId }, customersOf);
  const w = useWorkspace('prices.page_arrangement', PAGE);
  const panel = usePanel();
  const hand = useFieldHand({ onPlace: w.placeField, onOff: (id) => w.pin(id, false) });

  const address = search.toString();
  const q = useMemo(() => questionOf(new URLSearchParams(address)), [address]);
  const goods = items.read.at === 'ok' ? items.read.value : null;
  const item = goods?.find((i) => i.id === q.item);
  const customers = contacts.read.at === 'ok' ? contacts.read.value : NO_CUSTOMERS;
  const customer = customers.find((c) => c.id === q.contact);
  // The question waits for the lists: the unit comes from the item, the groups from the customer.
  const ready = goods !== null && contacts.read.at !== 'wait';
  const asked = useMemo<Question>(() => (ready ? q : { ...q, item: null }), [ready, q]);
  // Somebody or something the lists do not have is never taken for «Alle» or for another.
  const known = (q.contact === null || customer !== undefined) && (q.item === null || item !== undefined);
  const { priced, old, again } = usePrice(workspaceId, asked, item, customer?.segments ?? [], known);
  const [open, setOpen] = useState<'typed' | 'bad' | null>(null);
  // What stands on the page is not the answer to what the sentence says now.
  const stale = old || open !== null;
  // `wait`: another answer is on its way; `held`: the sentence is not finished, and nothing is.
  const held = !stale ? undefined : old && open === null ? 'wait' : 'held';
  const names = useMemo(() => new Map(customers.map((c) => [c.id, c.name])), [customers]);

  const ask = useCallback(
    // A chosen word is a step «Zurück» goes back to; a number being typed is not.
    (change: Partial<Question>, typed = false) => setSearch((was) => addressOf({ ...questionOf(was), ...change }), { replace: typed }),
    [setSearch],
  );

  if (items.read.at === 'denied' || contacts.read.at === 'denied') return <PermissionDenied />;
  if (items.read.at === 'error') return <ErrorBanner error={items.read.error} onRetry={items.again} context="read" />;
  if (contacts.read.at === 'error') return <ErrorBanner error={contacts.read.error} onRetry={contacts.again} context="read" />;
  if (goods === null || contacts.read.at === 'wait') return <Skeleton rows={6} labelKey="prices.loading" />;

  const mainUnit = item?.unit ?? null;
  // Another item's units and price are never shown for this one.
  const mine = priced !== null && priced.itemId === q.item ? priced : null;
  const facts: Facts | null = mine !== null && mine.answer.ok ? mine.answer.facts : null;
  const refused = mine !== null && !old && !mine.answer.ok ? mine.answer.error : null;
  const unit = q.unit ?? (mine === null ? null : (mine.unit ?? mainUnit));
  const units = (mine?.units ?? [{ unit: mainUnit ?? '', num: 1, den: 1 }]).map((u) => u.unit);
  const day = q.at ?? (q.at === null && facts !== null && !old ? facts.price.day : bookToday());

  const on = (id: string) => w.now.fields.includes(id);
  const stairs = (f: Facts, { level }: BoxRoom) => {
    const room = { t, locale, facts: f, mainUnit };
    const { price } = f;
    const own = item === undefined || hasPrice(item);
    const steps = stairsOf(room, (name) => (
      <Link className="prices-link link-inline" to={itemHref(q.item ?? '', 'preise')}>
        {name}
      </Link>
    ), own);
    return (
      <PriceStairs
        label={t('prices.stairs.label', { steps: steps.map((s, i) => `${i + 1} ${s.name} ${s.after}`).join(', '), price: price.minor === null ? '–' : formatMoney(price.minor, price.currency) })}
        unit={headOf(t, f)}
        steps={steps}
        {...(on('unused') ? { losers: losersOf(room, own) } : {})}
        compact={level < 2}
      />
    );
  };
  const draw: Record<string, (f: Facts, at: BoxRoom) => ReactNode> = {
    treppe: stairs,
    wann: (f) => <When facts={f} ask={ask} mainUnit={mainUnit} />,
    andere: (f, { width }) => <Others facts={f} ask={ask} names={names} width={width} />,
    mehr: (f) => <Many facts={f} ask={ask} />,
  };
  const boxName = (id: string) => t(`prices.box.${id}`);
  const specs: BoxSpec[] = PAGE.boxes.map((b) => ({ ...b, title: boxName(b.id), icon: ICON[b.id], content: (room) => (facts === null ? null : draw[b.id]!(facts, room)) }));

  const minor = facts?.price.minor ?? null;
  const said = facts === null || minor === null ? t('itemPage.sell.noPrice') : formatMoney(minor, facts.price.currency);

  return (
    <Workspace
      panel={
        panel.id !== 'fields' ? null : (
          <DockedPanel title={t('arrange.fields.title')} onClose={panel.close}>
            <FieldDrawer
              groups={[{ id: 'stairs', label: boxName('treppe'), fields: PAGE.fields.map((id) => ({ id, label: t(`prices.field.${id}`), words: '', value: '' })) }]}
              pinned={w.now.fields}
              onPin={w.pin}
              hand={hand}
              cards={specs.map((b) => ({ id: b.id, title: b.title, on: w.now.boxes.find((x) => x.id === b.id)?.off !== true }))}
              onCard={(id, shown) => w.showBox(id, shown, boxName(id))}
            />
          </DockedPanel>
        )
      }
    >
      <div className="prices" data-testid="prices-page">
        <SurfaceHeader
          title={t('prices.title')}
          actions={
            <>
              <ViewsMenu views={w.views} current={w.view} changed={w.changed} onOpen={w.openView} onKeep={w.keepView} onRemove={w.removeView} onReset={w.reset} onUndo={w.undo} canUndo={w.canUndo} />
              <IconButton icon="customize" name={t('arrange.fields.title')} context={t('prices.fieldsHint')} placement="bottom" aria-pressed={panel.id === 'fields'} onClick={() => panel.toggle('fields')} />
              <SurfaceHelp surface="Prices" />
            </>
          }
        />
        {goods.length === 0 ? (
          <EmptyState title={t('prices.empty.title')} hint={t('prices.empty.hint')} action={{ label: t('prices.empty.act'), to: '/items/new' }} />
        ) : (
          <>
            <div className="prices-ask">
              <Sentence question={q} items={goods} customers={customers} units={units} unit={unit} day={day} onAsk={ask} onOpen={setOpen}>
                {facts === null ? (
                  // The room of the price, so that the sentence stays where it is when the price comes.
                  q.item === null || refused !== null ? null : <p className="prices-price prices-price--first" data-old="wait" aria-hidden="true" />
                ) : (
                  <p className="prices-price" data-old={held} aria-live="polite" aria-busy={old || undefined}>
                    <strong>{said}</strong>
                    {minor === null || unitWord(t, facts.price.unit) === '' ? null : <span>{per(t, '', facts.price.unit).trim()}</span>}
                  </p>
                )}
              </Sentence>
            </div>
            {q.item === null ? null : refused !== null && hasMessage(`prices.refused.${refused.error}`) ? (
              // An answer, not a fault: the word that caused it is changed in the sentence above.
              <p className="prices-refused" role="alert">
                {t(refused.error !== 'not_found' ? `prices.refused.${refused.error}` : item === undefined ? 'prices.refused.goneItem' : 'prices.refused.goneCustomer')}
              </p>
            ) : refused !== null ? (
              <ErrorBanner error={refused} onRetry={again} context="read" />
            ) : facts === null ? (
              <Shape />
            ) : (
              <div className="prices-answer">
                <div data-old={held}>
                  <BoxBoard fixed specs={specs} boxes={w.now.boxes} onChange={(next, how, id) => w.setBoxes(next, how, boxName(id))} />
                </div>
                {held === 'wait' ? <span className="visually-hidden" role="status">{t('prices.loading')}</span> : null}
              </div>
            )}
          </>
        )}
      </div>
      <FieldFlying hand={hand} />
      {w.line}
    </Workspace>
  );
}
