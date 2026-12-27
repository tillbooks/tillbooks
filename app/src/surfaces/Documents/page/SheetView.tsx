/** Blatt (P21): the pages of `document_sheet` drawn op by op, exactly as the PDF draws them. No layout is decided here. */
import { memo, useMemo } from 'react';

import { useT } from '../../../i18n';
import { useWorkspaceId } from '../../../app/workspace';
import { ChevronRightGlyph } from '../../../components/icons';
import { Ib } from './parts';
import { useLogo, type SheetImage, type SheetOp, type SheetPage, type SheetRule, type SheetText } from './useSheet';

/** A PDF gray (0 black to 1 white) on the paper: ink at the strength that gray has on white. */
const ink = (gray: number) => (gray === 0 ? undefined : 1 - gray);

const Words = ({ o }: { o: SheetText }) => (
  <text x={o.x} y={o.y} fontSize={o.size} fontWeight={o.bold ? 700 : 400} opacity={ink(o.gray)} {...(o.width > 0 ? { textLength: o.width, lengthAdjust: 'spacingAndGlyphs' as const } : {})}>
    {o.text}
  </text>
);
const Rule = ({ o }: { o: SheetRule }) => <line x1={o.x1} y1={o.y1} x2={o.x2} y2={o.y2} strokeWidth={o.thickness} opacity={ink(o.gray)} className="beleg-ink-line" />;

/** The logo; its place stays empty where the file cannot be read. */
function Logo({ o }: { o: SheetImage }) {
  const href = useLogo(useWorkspaceId() ?? '', o.fileId);
  return href === null ? null : <image href={href} x={o.x} y={o.y} width={o.width} height={o.height} />;
}

/** The dark modules as one path; a draft has none to scan and shows the field struck through. */
function codePath(modules: readonly string[], size: number): string {
  const step = size / modules.length;
  let d = '';
  modules.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '1') continue;
      let to = x;
      while (row[to + 1] === '1') to++;
      d += `M${(x * step).toFixed(3)} ${(y * step).toFixed(3)}h${((to - x + 1) * step).toFixed(3)}v${step.toFixed(3)}h${(-(to - x + 1) * step).toFixed(3)}z`;
      x = to;
    }
  });
  return d;
}

/** Paper around the code, 4 mm in points: more than the four modules a reader needs, and short of the words beside it (5 mm). */
const QUIET = (4 * 72) / 25.4;

function Op({ o }: { o: SheetOp }) {
  if (o.op === 'text') return <Words o={o} />;
  if (o.op === 'rule') return <Rule o={o} />;
  if (o.op === 'watermark') {
    return (
      <text x={o.x} y={o.y} fontSize={o.size} fontWeight={700} textAnchor="middle" dominantBaseline="central" opacity={ink(o.gray)} transform={`rotate(${-o.angle} ${o.x} ${o.y})`} textLength={o.width} className="beleg-watermark">
        {o.text}
      </text>
    );
  }
  if (o.op === 'image') return <Logo o={o} />;
  // An op this page does not know yet draws nothing.
  if (o.op !== 'payment_part') return null;
  const c = o.code;
  return (
    <g>
      {o.rules.map((r, i) => <Rule key={`r${i}`} o={r} />)}
      {o.circles.map((k, i) => <circle key={`c${i}`} cx={k.x} cy={k.y} r={k.r} strokeWidth={k.thickness} className="beleg-ink-line" fill="none" />)}
      {o.texts.map((w, i) => <Words key={`t${i}`} o={w} />)}
      {c.modules === null ? (
        <g className="beleg-ink-line" strokeWidth={0.75} fill="none">
          <rect x={c.x} y={c.y} width={c.size} height={c.size} />
          <path d={`M${c.x} ${c.y}l${c.size} ${c.size}M${c.x + c.size} ${c.y}l${-c.size} ${c.size}`} />
        </g>
      ) : (
        <g className="beleg-code">
          <rect x={c.x - QUIET} y={c.y - QUIET} width={c.size + 2 * QUIET} height={c.size + 2 * QUIET} className="is-ground" />
          <path d={codePath(c.modules, c.size)} transform={`translate(${c.x} ${c.y})`} />
          {c.cross.map((k, i) => <rect key={`x${i}`} x={k.x} y={k.y} width={k.width} height={k.height} className={k.dark ? undefined : 'is-ground'} />)}
        </g>
      )}
    </g>
  );
}

/** Where a position stands on a page, so the open one is marked on the paper too. */
function band(page: SheetPage, id: string | null): { y: number; h: number } | null {
  if (id === null) return null;
  const own = page.ops.filter((o): o is SheetText => o.op === 'text' && o.ref?.id === id);
  if (own.length === 0) return null;
  const top = Math.min(...own.map((o) => o.y - o.size));
  const bottom = Math.max(...own.map((o) => o.y));
  return { y: top - 3, h: bottom - top + 8 };
}

export const SheetSvg = memo(function SheetSvg({ page, mark, label }: { page: SheetPage; mark: string | null; label: string }) {
  const b = useMemo(() => band(page, mark), [page, mark]);
  return (
    <svg viewBox={`0 0 ${page.width} ${page.height}`} role="img" aria-label={label} className="beleg-paper">
      {b !== null && <rect x={36} y={b.y} width={page.width - 72} height={b.h} className="beleg-paper-mark" />}
      {page.ops.map((o, i) => <Op key={i} o={o} />)}
    </svg>
  );
});

export interface SheetViewProps {
  pages: readonly SheetPage[];
  stale: boolean;
  at: number;
  onPage: (at: number) => void;
  mark: string | null;
  onBig: () => void;
}

export function SheetView({ pages, stale, at, onPage, mark, onBig }: SheetViewProps) {
  const t = useT();
  const n = Math.min(at, pages.length - 1);
  const page = pages[n];
  if (page === undefined) return null;
  const words = t('beleg.sheet.page', { n: n + 1, of: pages.length });
  return (
    <div className={`beleg-sheet${stale ? ' is-stale' : ''}`} aria-busy={stale}>
      <button type="button" className="beleg-paper-open" data-field="sheet" aria-label={t('beleg.sheet.enlarge', { page: words })} onClick={onBig}>
        <SheetSvg page={page} mark={mark} label={words} />
      </button>
      {pages.length > 1 && (
        <div className="beleg-pager">
          <Ib quiet name={t('beleg.sheet.previous')} disabled={n === 0} onClick={() => onPage(n - 1)}>
            <ChevronRightGlyph size={16} className="is-back" />
          </Ib>
          <span className="t-num" role="status">{words}</span>
          <Ib quiet name={t('beleg.sheet.next')} disabled={n === pages.length - 1} onClick={() => onPage(n + 1)}>
            <ChevronRightGlyph size={16} />
          </Ib>
        </div>
      )}
    </div>
  );
}

/** Every page large, side by side where there is room; a click or Escape goes back. */
export function SheetPages({ pages, onClose }: { pages: readonly SheetPage[]; onClose: () => void }) {
  const t = useT();
  return (
    <div className="beleg-big" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      {pages.map((p, i) => (
        <button key={p.number} type="button" className="beleg-paper-open is-big" autoFocus={i === 0} aria-label={t('beleg.sheet.shrink')} onClick={onClose}>
          <SheetSvg page={p} mark={null} label={t('beleg.sheet.page', { n: i + 1, of: pages.length })} />
        </button>
      ))}
    </div>
  );
}
