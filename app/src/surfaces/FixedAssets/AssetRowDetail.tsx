/**
 * D241 (area 11 Anlagen) and the UI pass of 25.11.2026 (the owner's pick A "Liste mit Zeile"): what an asset row
 * shows when it opens below itself. Its head (number, status, its verbs as icons with their words on hover), then
 * two columns: its facts on the left (only those it has), its parts on the right as steps, one at a time: Plan,
 * Bewegungen, Umbuchungen, Wartung, Dateien and, while it is in use, Abgang. Nothing opens in a drawer.
 *
 * The journal links here by `?asset=<id>` (an-use-journal-link); the register opens the row from the URL.
 *
 * D241 (an-meth-change, an-ch-extra): the two corrections sit behind the row's Mehr, each only while its setting is
 * on and the asset is in use; the register decides and passes the act. The method changes the asset went through
 * follow its facts. Aufteilen is the vocabulary's own glyph, its words on hover (an-stamm-split).
 *
 * Plan and Wartung load in `AssetRowParts`; Bewegungen, Umbuchungen and Abgang carry the register's state and acts,
 * so the register renders them (`partNode`). Dateien is the shared E00 `LinkedFiles` panel for the OP3 pair
 * (`asset`, id), so the purchase invoice, the photos and the contracts hang on the asset (an-use-files).
 */
import { useId, useRef, type ReactNode } from 'react';

import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Status, type StatusKind } from '../../components/Status';
import { LinkedFiles } from '../Files/LinkedFiles';
import type { Asset } from './AssetRegister';
import { MethodChangeHistory } from './AssetCorrections';
import { AssetMaintenancePart, AssetPlanPart, partsFor, type AssetRowPart } from './AssetRowParts';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');

export interface AssetRowDetailProps {
  asset: Asset;
  workspaceId: string;
  statusKind: StatusKind;
  categoryLabel: string;
  locationLabel: string;
  responsibleLabel: string;
  costCenterLabel: string;
  supplierLabel: string;
  canWrite: boolean;
  onEdit: () => void;
  /** The step shown on the right. */
  part: AssetRowPart;
  onPart: (part: AssetRowPart) => void;
  /** STOP 3 (11): how many entries a part holds, where the register knows it; shown after the part's word. */
  counts?: Partial<Record<AssetRowPart, number>>;
  /** The body of the register-owned steps (Bewegungen, Umbuchungen, Abgang) while one of them is chosen. */
  partNode?: ReactNode;
  /** The acts under a draft (Zugang buchen, Eröffnungsbilanz). */
  draftActs?: ReactNode;
  /** D241 an-meth-change, an-ch-extra: the corrections behind Mehr, present only while their setting is on. */
  more?: OverflowMenuItem[];
  /** D241 an-stamm-split: present only while `assets.split` is on and the asset is in use. */
  onSplit?: () => void;
  /** Round 3 (new 6): Umbuchen in the head, present while the asset can move and the person may write. */
  onTransfer?: () => void;
  /** The step «Kostenstellen» (26.12.2026), present only while `assets.cost_center_shares` is on. */
  costCentersNode?: ReactNode;
}

type FactsInput = Pick<AssetRowDetailProps, 'asset' | 'categoryLabel' | 'locationLabel' | 'responsibleLabel' | 'costCenterLabel' | 'supplierLabel'>;

/** The asset's facts, only those it has, in one order for both layouts. */
function assetFacts(props: FactsInput, t: ReturnType<typeof useT>, cal: ReturnType<typeof useCalendarFormat>): [string, ReactNode][] {
  const a = props.asset;
  const facts: [string, ReactNode][] = [];
  const add = (key: string, value: ReactNode | null | undefined) => {
    if (value !== null && value !== undefined && value !== '') facts.push([t(key), value]);
  };
  add('assets.register.field.category', props.categoryLabel);
  add('assets.register.field.acquired', cal.date(a.acquisitionDate));
  add('assets.register.field.cost', money(a.acquisitionCostRappen));
  add('assets.detail.accumulated', money(a.accumulatedDeprRappen));
  add('assets.register.col.nbv', money(a.netBookValueRappen));
  // STOP 3 (13): the depreciation basis always shows: the method, then its life or rate, then where it starts.
  add('assets.correction.method', a.depreciationMethod === '' ? null : t(`assets.method.${a.depreciationMethod}`));
  add('assets.register.field.life', a.usefulLifeMonths === null ? null : String(a.usefulLifeMonths));
  add('assets.form.field.depreciationStart', a.depreciationStartDate === null ? null : cal.date(a.depreciationStartDate));
  add('assets.form.field.decliningRate', a.decliningRateBp === null ? null : String(a.decliningRateBp / 100));
  add('assets.form.field.totalUnits', typeof a.totalEstimatedUnits === 'number' ? String(a.totalEstimatedUnits) : null);
  add('assets.form.field.unitName', a.depreciationMethod === 'units_of_production' ? a.unitName : null);
  add('assets.form.field.residual', a.residualValueRappen > 0 ? money(a.residualValueRappen) : null);
  add('assets.form.field.location', props.locationLabel);
  add('assets.form.field.responsible', props.responsibleLabel);
  add('assets.form.field.costCenter', props.costCenterLabel);
  add('assets.form.field.supplier', props.supplierLabel);
  add('assets.register.field.serial', a.serialNumber);
  add('assets.form.field.barcode', a.barcode);
  add('assets.form.field.manufacturer', [a.manufacturer, a.model].filter((x) => x !== null && x !== '').join(' ') || null);
  add('assets.form.field.warrantyUntil', a.warrantyUntil === null ? null : cal.date(a.warrantyUntil));
  add('assets.form.field.insuranceValue', a.insuranceValueRappen === null ? null : money(a.insuranceValueRappen));
  add('assets.form.field.inputTax', a.inputTaxRappen === null ? null : money(a.inputTaxRappen));
  add('assets.form.field.ownership', a.ownership === 'leased' ? t('assets.ownership.leased') : null);
  add('assets.form.field.leaseRemaining', a.leaseRemainingRappen === null ? null : money(a.leaseRemainingRappen));
  add('assets.form.field.pledged', a.pledged === true ? t('assets.detail.yes') : null);
  add('assets.form.field.retentionOfTitle', a.retentionOfTitle === true ? t('assets.detail.yes') : null);
  return facts;
}

function Facts({ facts }: { facts: [string, ReactNode][] }) {
  return (
    <dl className="fa-facts">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Round 3 (new 6): the opened asset's head acts, the same in both layouts: Beleg (its Dateien, where the purchase
 * invoice hangs), Umbuchen, Aufteilen while on, the pencil, and Mehr with every other verb of the row.
 */
function HeadActions(props: {
  number: string;
  canWrite: boolean;
  onEdit: () => void;
  onBeleg: () => void;
  onTransfer?: () => void;
  onSplit?: () => void;
  more: OverflowMenuItem[];
}) {
  const t = useT();
  return (
    <span className="fa-row-detail-actions">
      <IconButton icon="attach" name={t('assets.row.beleg')} small context={props.number} onClick={props.onBeleg} />
      {props.onTransfer !== undefined && (
        <IconButton icon="share" name={t('assets.row.transfer')} small context={props.number} onClick={props.onTransfer} />
      )}
      {props.onSplit !== undefined && (
        <IconButton icon="split" small context={t('assets.split.context', { number: props.number })} onClick={props.onSplit} />
      )}
      {props.canWrite && <IconButton icon="edit" small context={props.number} onClick={props.onEdit} />}
      {props.more.length > 0 && <OverflowMenu label={t('assets.row.more', { number: props.number })} items={props.more} />}
    </span>
  );
}

export function AssetRowDetail(props: AssetRowDetailProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const partsId = useId();
  const a = props.asset;
  const facts = assetFacts(props, t, cal);

  const parts = partsFor(a.status, props.costCentersNode !== undefined);
  const part = parts.includes(props.part) ? props.part : 'plan';
  const more = props.more ?? [];

  return (
    <div className="fa-row-detail" data-asset={a.id}>
      <div className="fa-row-detail-head">
        <span className="fa-code">{a.number}</span>
        <Status kind={props.statusKind} label={t(`assets.status.${a.status}`)} />
        <HeadActions
          number={a.number}
          canWrite={props.canWrite}
          onEdit={props.onEdit}
          onBeleg={() => props.onPart('files')}
          {...(props.onTransfer !== undefined ? { onTransfer: props.onTransfer } : {})}
          {...(props.onSplit !== undefined ? { onSplit: props.onSplit } : {})}
          more={more}
        />
      </div>
      <div className="fa-row-two">
        <div className="fa-row-left">
          <Facts facts={facts} />
          <MethodChangeHistory workspaceId={props.workspaceId} asset={a} />
        </div>
        <div className="fa-row-right">
          <span className="visually-hidden" id={partsId}>
            {t('assets.row.parts', { number: a.number })}
          </span>
          <div className="fa-steps" role="group" aria-labelledby={partsId} data-tight={parts.length > 6 ? '' : undefined}>
            {parts.map((p) => (
              <button
                key={p}
                type="button"
                className="btn btn--ghost btn--sm fa-step"
                aria-pressed={p === part}
                onClick={() => {
                  if (p !== part) props.onPart(p);
                }}
              >
                {t(`assets.row.part.${p}`)}
                {props.counts?.[p] !== undefined && props.counts[p]! > 0 && <span className="fa-step-count">{props.counts[p]}</span>}
              </button>
            ))}
          </div>
          <div className="fa-part" data-part={part}>
            {part === 'plan' ? (
              <AssetPlanPart workspaceId={props.workspaceId} assetId={a.id} status={a.status} nbvRappen={a.netBookValueRappen} />
            ) : part === 'cc' ? (
              props.costCentersNode
            ) : part === 'mnt' ? (
              <AssetMaintenancePart workspaceId={props.workspaceId} assetId={a.id} />
            ) : part === 'files' ? (
              <LinkedFiles workspaceId={props.workspaceId} entityKind="asset" entityId={a.id} title={t('assets.detail.files')} />
            ) : (
              props.partNode
            )}
          </div>
        </div>
      </div>
      {props.draftActs}
    </div>
  );
}

export interface AssetRecordViewProps extends FactsInput {
  workspaceId: string;
  statusKind: StatusKind;
  canWrite: boolean;
  onEdit: () => void;
  more?: OverflowMenuItem[];
  onSplit?: () => void;
  onTransfer?: () => void;
  draftActs?: ReactNode;
  costCentersNode?: ReactNode;
  /** The register-owned parts, all shown at once. */
  movNode: ReactNode;
  trfNode: ReactNode;
  /** The disposal while it is being prepared; otherwise the act that prepares it. */
  dispNode: ReactNode;
  onPrepareDispose?: () => void;
  /** On a phone the asset is its own view: the way back to the list. */
  onBack?: () => void;
}

/**
 * The owner's kept option C "Liste und Anlage nebeneinander" (`assets.page_layout = split`): the whole asset at
 * once, without steps: its facts, then Plan, Bewegungen, Umbuchungen, Wartung, Dateien and, last, Abgang.
 */
export function AssetRecordView(props: AssetRecordViewProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const a = props.asset;
  const facts = assetFacts(props, t, cal);
  const parts = partsFor(a.status);
  const more = props.more ?? [];
  const recordRef = useRef<HTMLElement>(null);
  // Beleg and Umbuchen in the head bring their section into view (every part is on the page in this layout).
  const reveal = (part: AssetRowPart) => {
    const el = recordRef.current?.querySelector<HTMLElement>(`[data-part='${part}']`);
    if (el !== null && el !== undefined && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
  };
  const section = (part: AssetRowPart, body: ReactNode) => (
    <section className="fa-record-part" aria-label={t(`assets.row.part.${part}`)} data-part={part}>
      <h3 className="fa-drawer-subtitle">{t(`assets.row.part.${part}`)}</h3>
      {body}
    </section>
  );
  return (
    <article ref={recordRef} className="fa-record" data-asset={a.id} aria-label={`${a.number} ${a.name}`}>
      {props.onBack !== undefined && (
        <button type="button" className="btn btn--ghost btn--sm fa-record-back" onClick={props.onBack}>
          {'← '}
          {t('assets.register.title')}
        </button>
      )}
      <div className="fa-row-detail-head">
        <span className="fa-code">{a.number}</span>
        <Status kind={props.statusKind} label={t(`assets.status.${a.status}`)} />
        <HeadActions
          number={a.number}
          canWrite={props.canWrite}
          onEdit={props.onEdit}
          onBeleg={() => reveal('files')}
          {...(props.onTransfer !== undefined
            ? {
                onTransfer: () => {
                  props.onTransfer?.();
                  reveal('trf');
                },
              }
            : {})}
          {...(props.onSplit !== undefined ? { onSplit: props.onSplit } : {})}
          more={more}
        />
      </div>
      <h2 className="fa-record-name">{a.name}</h2>
      <Facts facts={facts} />
      <MethodChangeHistory workspaceId={props.workspaceId} asset={a} />
      {props.draftActs}
      {section('plan', <AssetPlanPart workspaceId={props.workspaceId} assetId={a.id} status={a.status} nbvRappen={a.netBookValueRappen} curve />)}
      {props.costCentersNode !== undefined && section('cc', props.costCentersNode)}
      {section('mov', props.movNode)}
      {parts.includes('trf') && section('trf', props.trfNode)}
      {section('mnt', <AssetMaintenancePart workspaceId={props.workspaceId} assetId={a.id} />)}
      {section('files', <LinkedFiles workspaceId={props.workspaceId} entityKind="asset" entityId={a.id} title={t('assets.detail.files')} />)}
      {parts.includes('disp') &&
        section(
          'disp',
          props.dispNode ?? (
            <div className="fa-part-acts">
              <button type="button" className="btn btn--secondary" disabled={props.onPrepareDispose === undefined} onClick={props.onPrepareDispose}>
                {t('assets.row.disp.prepare')}
              </button>
            </div>
          ),
        )}
    </article>
  );
}
