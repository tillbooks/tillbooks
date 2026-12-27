/**
 * The tabs behind the first page: each is one entry here. «Planung», «Preise» and «Kosten» show what TILL already keeps for them until their own slices.
 */
import { useMemo, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { formatMoney, useI18n, useT } from '../../../i18n';
import { itemHref } from '../../../lib/addresses';
import { ItemMarginScheme } from '../../Purchasing/ItemMarginScheme';
import { ItemSites } from '../ItemSites';
import type { Item } from '../model';
import { SetComponents, type SetComponentRow } from '../SetComponents';
import { BoxTable, CostFacts, PriceFacts, type FactsProps } from './boxes';
import type { TabId } from './catalogue';
import type { Desk } from './desk';
import { EinheitenTab } from './einheiten';
import { EinkaufTab } from './einkauf';
import { Card, FieldSheet } from './FieldValue';
import type { FormRules } from './formRules';
import { GROUPS, unitWord } from './itemFields';
import { isDoor, LagerTab } from './lager';
import { TabRoom } from './parts/TabRoom';
import { rows, useRead } from './useRead';
import { VerkaufTab } from './verkauf';

export interface TabProps {
  desk: Desk;
  rules: FormRules;
  facts: FactsProps;
  /** Every item of the book: the variants, and what a set can hold. */
  items: readonly Item[];
  set: { components: readonly SetComponentRow[]; asSet: boolean; onSaved: (rows: SetComponentRow[]) => void };
}

function Sheet({ desk, ids }: { desk: Desk; ids: readonly string[] }) {
  const fields = desk.fields.filter((f) => ids.includes(f.id));
  return fields.length === 0 ? null : (
    <Card>
      <FieldSheet desk={desk} fields={fields} />
    </Card>
  );
}

/** The parts of a set, the warehouses and the margin scheme write over the item's desk themselves. */
function Margin({ desk }: { desk: Desk }) {
  return <ItemMarginScheme workspaceId={desk.workspaceId} itemId={desk.item.id} />;
}
function Sites({ desk }: { desk: Desk }) {
  const t = useT();
  return <ItemSites workspaceId={desk.workspaceId} itemId={desk.item.id} unit={unitWord(t, desk.item.unit)} />;
}
function Parts({ desk, items, set }: Pick<TabProps, 'desk' | 'items' | 'set'>) {
  return <SetComponents workspaceId={desk.workspaceId} itemId={desk.item.id} items={items.filter((i) => i.archived !== true)} components={set.components} canManage={desk.canEdit} onSaved={set.onSaved} />;
}

interface Custom {
  key: string;
  labelI18n: Record<string, string>;
  value: unknown;
}
const custom = (body: Record<string, unknown>): Custom[] => rows(body.values);

function Stammdaten({ desk, rules, items, set, facts }: TabProps) {
  const { t, locale } = useI18n();
  const own = useRead('list_field_values', desk.isNew ? null : { workspaceId: desk.workspaceId, entityKind: 'item', entityId: desk.item.id }, custom).read;
  const variants = useMemo(() => (desk.isNew ? [] : items.filter((i) => i.variantOfId === desk.item.id)), [items, desk.isNew, desk.item.id]);
  const parent = desk.room.parent;
  return (
    <>
      {GROUPS.map((g) => {
        // What is worked out never stands among what is set (S10): the margin is on «Preise».
        const fields = desk.fields.filter((f) => f.group === g && f.id !== 'own.margin');
        return fields.length === 0 ? null : (
          <Card key={g} title={t(`itemPage.group.${g}`)}>
            <FieldSheet desk={desk} fields={fields} />
          </Card>
        );
      })}
      {rules.hides('options') || (variants.length === 0 && parent === undefined) ? null : (
        <Card title={t('item.group.options')}>
          <BoxTable
            label={t('item.group.options')}
            cells={[
              { key: 'name', head: t('itemPage.field.base.name') },
              { key: 'no', head: t('itemPage.field.base.number') },
              { key: 'price', head: t('itemPage.field.sales.list_price'), num: true },
            ]}
            lines={(parent === undefined ? variants : [parent]).map((v) => ({ key: v.id, at: [<Link to={itemHref(v.id, 'stammdaten')}>{v.name}</Link>, v.sku ?? '–', formatMoney(v.defaultUnitPriceMinor, v.currency ?? facts.baseCurrency)] }))}
          />
        </Card>
      )}
      {desk.isNew || rules.hides('set_components') || (set.components.length === 0 && !set.asSet) ? null : (
        <Card title={t('item.group.set_components')}>
          <Parts desk={desk} items={items} set={set} />
        </Card>
      )}
      {rules.hides('custom_fields') || own.at !== 'ok' || own.value.length === 0 ? null : (
        <Card title={t('item.group.custom_fields')}>
          <div className="ipage-sheet">
            {own.value.map((f) => (
              <div className="ipage-sheet__row" key={f.key}>
                <span className="ipage-sheet__label">{f.labelI18n[locale] ?? f.labelI18n['de-CH'] ?? f.key}</span>
                <span className="ip">
                  <span className="ip__text">{typeof f.value === 'string' || typeof f.value === 'number' ? String(f.value) : JSON.stringify(f.value)}</span>
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}
    </>
  );
}

/** Which figure of «Lager» stands open, in the address (S24): a link to «Reserviert» opens that, and a reload keeps it. */
export const FIGURE = 'zahl';

function Einkauf({ desk }: TabProps) {
  return (
    <>
      {desk.isNew ? null : <EinkaufTab itemId={desk.item.id} unit={desk.item.unit ?? null} />}
      {/* The field stands here only while it decides: a new item, or one that is not bought. Its place is «Stammdaten». */}
      {desk.isNew || desk.item.isPurchased === false ? <Sheet desk={desk} ids={['base.is_purchased']} /> : null}
      {desk.isNew ? null : <Margin desk={desk} />}
    </>
  );
}

function Lager({ desk }: TabProps) {
  const [search, setSearch] = useSearchParams();
  const asked = search.get(FIGURE);
  const kept = desk.item.stockType === 'stocked';
  return (
    <>
      {desk.isNew ? null : (
        <LagerTab
          itemId={desk.item.id}
          sel={isDoor(asked) ? asked : 'on_hand'}
          onSel={(door) =>
            setSearch(
              (was) => {
                const next = new URLSearchParams(was);
                if (door === 'on_hand') next.delete(FIGURE);
                else next.set(FIGURE, door);
                return next;
              },
              { replace: true },
            )
          }
        />
      )}
      {desk.isNew || !kept ? <Sheet desk={desk} ids={['base.stock_kept', 'stock.default_bin']} /> : null}
      {desk.isNew || !kept ? null : <Sites desk={desk} />}
    </>
  );
}

function Preise(props: TabProps) {
  return (
    <>
      {props.desk.isNew ? null : (
        <Card>
          <PriceFacts {...props.facts} />
        </Card>
      )}
      <Sheet desk={props.desk} ids={['sales.list_price', 'sales.price_currency', 'sales.vat_code']} />
    </>
  );
}

function Verkauf({ desk, rules }: TabProps) {
  const { item, isNew } = desk;
  const figures = !isNew && !rules.hides('figures');
  // The fields stand here only while they decide: on a new item, and on one that is not sold or is blocked.
  const decides = !figures || item.isSold === false || (item.saleBlock ?? 'none') !== 'none';
  return (
    <>
      {!figures ? null : <VerkaufTab itemId={item.id} unit={item.unit ?? null} />}
      {decides ? <Sheet desk={desk} ids={['sales.is_sold', 'sales.block', 'sales.block_reason']} /> : null}
    </>
  );
}

function Kosten({ desk, facts }: TabProps) {
  return (
    <>
      {desk.isNew || desk.costs !== 'yes' ? null : (
        <Card>
          <CostFacts {...facts} />
        </Card>
      )}
      <Sheet desk={desk} ids={['cost.typed_cost']} />
    </>
  );
}

/** Several units: only a stored item has them. */
function Einheiten({ desk }: TabProps) {
  return <EinheitenTab itemId={desk.item.id} canEdit={desk.canEdit} door={desk.door} />;
}

const TABS: Record<Exclude<TabId, 'artikel'>, (props: TabProps) => ReactNode> = {
  lager: Lager,
  planung: ({ desk }) => <Sheet desk={desk} ids={['own.reorder_point']} />,
  einkauf: Einkauf,
  preise: Preise,
  verkauf: Verkauf,
  kosten: Kosten,
  einheiten: Einheiten,
  stammdaten: Stammdaten,
};

export function TabContent({ tab, ...props }: TabProps & { tab: Exclude<TabId, 'artikel'> }) {
  const Content = TABS[tab];
  return (
    <TabRoom>
      <Content {...props} />
    </TabRoom>
  );
}
