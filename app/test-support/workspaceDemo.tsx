/**
 * The workspace kit on one page, for its tests and its pictures: never a route of the Studio. `workspace-demo.html` serves it from
 * `vite` alone. The arrangement is kept through the real preference store under a preference that exists (`area.layout`), whose
 * answers come from this browser. SYNTHETIC BY CONSTRUCTION: every item, company and figure is invented.
 */
import { useMemo, useState, type ReactNode } from 'react';

import { prefDef, prefValueFits, type PrefValue } from '../../src/core/customization/prefDefs/index.js';
import { ClockGlyph, CompanyGlyph, HashGlyph, ListGlyph, PayoutGlyph, TagGlyph } from '../src/components/icons';
import { SurfaceHeader } from '../src/components/SurfaceHeader';
import type { Catalogue } from '../src/components/workspace/arrangement';
import { BoxBoard, type BoxRoom, type BoxSpec } from '../src/components/workspace/BoxBoard';
import { DockedPanel, usePanel, Workspace } from '../src/components/workspace/DockedPanel';
import { FieldDrawer, FieldFlying, FieldPlace, useFieldHand, type FieldGroup } from '../src/components/workspace/fields';
import { useWorkspace } from '../src/components/workspace/useWorkspace';
import { ViewsMenu } from '../src/components/workspace/ViewsMenu';
import { WorkspaceTabs } from '../src/components/workspace/WorkspaceTabs';
import { IconButton } from '../src/components/IconButton';
import type { Transport } from '../src/lib/client';

export const DEMO_PREF = 'area.layout';

/** `prefs_list` and `prefs_set` as the engine answers them, over any storage. */
export function prefsTransport(storage: Pick<Storage, 'getItem' | 'setItem'>, seen: { action: string; input: Record<string, unknown> }[] = [], refuse: () => boolean = () => false): Transport {
  const read = (): PrefValue | undefined => {
    const raw = storage.getItem('demo-pref');
    return raw === null ? undefined : (JSON.parse(raw) as PrefValue);
  };
  return async (action, input) => {
    seen.push({ action, input: input as Record<string, unknown> });
    const def = prefDef(DEMO_PREF)!;
    if (action === 'prefs_list') return { status: 200, body: { ok: true, prefs: [{ ...def, value: read() ?? def.default, isDefault: read() === undefined }] } } as never;
    if (action !== 'prefs_set') return { status: 404, body: { ok: false, error: 'unknown_action' } };
    const value = (input as { value: PrefValue }).value;
    if (refuse() || !prefValueFits(def.schema, value)) return { status: 422, body: { ok: false, error: 'invalid_value' } };
    storage.setItem('demo-pref', JSON.stringify(value));
    return { status: 200, body: { ok: true, key: DEMO_PREF, value, isDefault: false } } as never;
  };
}

const GROUPS: FieldGroup[] = [
  {
    id: 'names',
    label: 'Name und Nummern',
    fields: [
      { id: 'category', label: 'Kategorie', value: 'Kabel und Leitungen', words: 'gruppe warengruppe' },
      { id: 'gtin', label: 'Strichcode (GTIN)', value: '2000000000015', words: 'ean barcode' },
      { id: 'maker', label: 'Hersteller', value: 'Muster Kabel AG' },
      { id: 'makerNo', label: 'Herstellernummer', value: '' },
    ],
  },
  {
    id: 'units',
    label: 'Einheiten',
    fields: [
      { id: 'unit', label: 'Haupteinheit', value: 'Meter' },
      { id: 'pack', label: 'Umrechnung', value: "1 Bund = 25 m; 1 Palette = 1'000 m", words: 'faktor gebinde' },
    ],
  },
  {
    id: 'trade',
    label: 'Einkauf und Verkauf',
    fields: [
      { id: 'price', label: 'Listenpreis', value: 'CHF 1.50 je m' },
      { id: 'vat', label: 'MWST-Code Verkauf', value: '8.1 %' },
      { id: 'supplier', label: 'Hauptlieferant', value: 'Muster Kabel AG' },
      { id: 'bin', label: 'Stammplatz', value: 'Gestell A, Fach 3' },
      { id: 'lead', label: 'Lieferzeit', value: '14 Tage' },
    ],
  },
  { id: 'more', label: 'Weitere', fields: Array.from({ length: 70 }, (_, i) => ({ id: `extra_${i}`, label: `Merkmal ${i + 1}`, value: '' })) },
];

const TABS = [
  ['artikel', 'Artikel'],
  ['lager', 'Lager'],
  ['planung', 'Planung'],
  ['einkauf', 'Einkauf'],
  ['preise', 'Preise'],
  ['verkauf', 'Verkauf'],
  ['kosten', 'Kosten'],
  ['stammdaten', 'Stammdaten'],
] as const;

export const DEMO: Catalogue = {
  boxes: [
    { id: 'lager', x: 0, y: 0, w: 8, h: 11, lv: 2, levels: 3 },
    { id: 'planung', x: 8, y: 0, w: 4, h: 8 },
    { id: 'einkauf', x: 0, y: 11, w: 4, h: 10 },
    { id: 'preise', x: 4, y: 11, w: 4, h: 10, levels: 2 },
    { id: 'verkauf', x: 8, y: 8, w: 4, h: 11 },
    { id: 'kosten', x: 0, y: 21, w: 8, h: 5 },
  ],
  fields: GROUPS.flatMap((g) => g.fields.map((f) => f.id)),
  startFields: ['category', 'unit', 'pack', 'gtin', 'price', 'vat', 'supplier', 'bin'],
  tabs: TABS.map(([id]) => id),
  fixedTab: 'artikel',
};

const text = ['Stand', 'Ort'];

function Rows({ head, rows, shown = rows.length, columns = head.length }: { head: string[]; rows: ReactNode[][]; shown?: number; columns?: number }) {
  return (
    <>
      <table className="demo-rows">
        <thead>
          <tr>
            {head.slice(0, columns).map((h) => (
              <th key={h} data-text={text.includes(h) || undefined}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((r, i) => (
            <tr key={i}>
              {r.slice(0, columns).map((c, k) => (
                <td key={k} data-text={text.includes(head[k]!) || undefined}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {shown < rows.length ? <p className="demo-dim">{`${shown} von ${rows.length}`}</p> : null}
    </>
  );
}

const Figure = ({ word, value, unit, note }: { word: string; value: string; unit: string; note: string }) => (
  <div className="demo-figure">
    <span className="demo-dim">{word}</span>
    <strong>
      {value} <small>{unit}</small>
    </strong>
    <span className="demo-dim">{note === '' ? '\u00a0' : note}</span>
  </div>
);

const CONTENT: Record<string, { title: string; icon: ReactNode; draw: (room: BoxRoom) => ReactNode }> = {
  lager: {
    title: 'Lager',
    icon: <CompanyGlyph size={16} />,
    draw: ({ level }) => (
      <>
        <div className="demo-line">
          <Figure word="Am Lager" value="115" unit="m" note="Winterthur 83 · Chur 32" />
          <Figure word="Gesperrt" value="18" unit="m" note="Wasserschaden" />
          <Figure word="Reserviert" value="90" unit="m" note="2 Aufträge" />
          <Figure word="Frei" value="7" unit="m" note="" />
        </div>
        {level < 2 ? null : <Rows head={['Ort', 'Am Lager', 'Gesperrt', 'Reserviert']} rows={[['Winterthur', '83 m', '18 m', '50 m'], ['Chur', '32 m', '0 m', '40 m']]} />}
        {level < 3 ? null : <Rows head={['Charge', 'Ort', 'Menge']} rows={Array.from({ length: 4 }, (_, i) => [`B-00${16 + i}`, i % 2 === 0 ? 'Winterthur' : 'Chur', `${20 + i * 5} m`])} />}
      </>
    ),
  },
  planung: { title: 'Planung', icon: <ClockGlyph size={16} />, draw: () => (
      <>
        <div className="demo-curve" />
        <p className="demo-text">Bestellen am 02.01.2027, 12 Bund = 300 m</p>
        <p className="demo-text">Bestellpunkt 189 m</p>
      </>
    ) },
  einkauf: { title: 'Einkauf', icon: <ListGlyph size={16} />, draw: ({ width }) => <Rows columns={width < 330 ? 2 : 3} head={['Lieferant', 'CHF je m', 'Stand']} rows={[['Muster Kabel AG', '0.84', 'Hauptlieferant'], ['Beispiel Draht GmbH', '0.76', 'gültig'], ['Kabelwerk Demo AG', '0.91', 'Preis abgelaufen'], ['Elektro Demo AG', '0.88', 'gesperrt']]} /> },
  preise: { title: 'Preise', icon: <TagGlyph size={16} />, draw: ({ level }) => <Rows head={['Wer', 'CHF je m', 'Marge']} shown={level < 2 ? 4 : 7} rows={[['Alle', '1.50', '42.0 %'], ['Gruppe Handwerk', '1.44', '39.4 %'], ['Muster Bau AG', '1.48', '41.2 %'], ['Muster Elektro AG', '1.44', '39.4 %'], ['Beispiel Haustechnik GmbH', '1.42', '38.7 %'], ['Muster Immobilien AG', '1.50', '42.0 %'], ['Beispiel Montage GmbH', '1.46', '40.4 %']]} /> },
  verkauf: { title: 'Verkauf', icon: <PayoutGlyph size={16} />, draw: () => <Rows head={['Kunde', '2026']} rows={[['Muster Elektro AG', "1'260 m"], ['Muster Bau AG', '820 m'], ['Beispiel Haustechnik GmbH', '560 m'], ['Muster Immobilien AG', '310 m'], ['Übrige', '609 m']]} /> },
  kosten: { title: 'Kosten', icon: <HashGlyph size={16} />, draw: () => <p className="demo-text">Einstand 0.80 CHF je m, Lagerwert CHF 92.00</p> },
};

const VALUE = new Map(GROUPS.flatMap((g) => g.fields.map((f) => [f.id, f] as const)));

export function WorkspaceDemo() {
  const w = useWorkspace(DEMO_PREF, DEMO);
  const panel = usePanel();
  const [tab, setTab] = useState('artikel');
  const hand = useFieldHand({ onPlace: w.placeField, onOff: (id) => w.pin(id, false) });
  const specs = useMemo<BoxSpec[]>(() => DEMO.boxes.map((b) => ({ ...b, title: CONTENT[b.id]!.title, icon: CONTENT[b.id]!.icon, content: CONTENT[b.id]!.draw, onOpen: () => setTab(b.id) })), []);
  const nameOf = (id: string) => CONTENT[id]?.title ?? '';
  return (
    <Workspace
      panel={
        panel.id !== 'fields' ? null : (
          <DockedPanel title="Felder" onClose={panel.close}>
            <FieldDrawer groups={GROUPS} pinned={w.now.fields} onPin={w.pin} hand={hand} cards={w.now.boxes.map((b) => ({ id: b.id, title: nameOf(b.id), on: !b.off }))} onCard={(id, on) => w.showBox(id, on, nameOf(id))} />
          </DockedPanel>
        )
      }
    >
      <SurfaceHeader
        title="Kabel 3 × 1.5"
        back={false}
        actions={
          <>
            <ViewsMenu views={w.views} current={w.view} changed={w.changed} onOpen={w.openView} onKeep={w.keepView} onRemove={w.removeView} onReset={w.reset} onUndo={w.undo} canUndo={w.canUndo} />
            <IconButton icon="customize" name="Felder" context="Auf die erste Seite nehmen" aria-pressed={panel.id === 'fields'} onClick={() => panel.toggle('fields')} />
          </>
        }
      />
      <WorkspaceTabs label="Artikel" tabs={TABS.map(([id, label]) => ({ id, label }))} fixed="artikel" value={w.now.tabs} activeId={tab} onOpen={setTab} onMove={w.moveTab} onShow={w.showTab} onReset={w.resetTabs}>
        {tab !== 'artikel' ? (
          <p className="demo-dim">{TABS.find(([id]) => id === tab)?.[1]}</p>
        ) : (
          <>
            <section className="demo-card">
              <FieldPlace label="Felder auf der ersten Seite" hand={hand} fields={w.now.fields.map((id) => VALUE.get(id)!)} onMove={w.stepField} render={(f) => <span tabIndex={0} className="demo-value">{f.value === '' ? 'Leer' : f.value}</span>} />
            </section>
            <BoxBoard specs={specs} boxes={w.now.boxes} onChange={(next, act, id) => w.setBoxes(next, act, nameOf(id))} />
          </>
        )}
      </WorkspaceTabs>
      <FieldFlying hand={hand} />
      {w.line}
    </Workspace>
  );
}
