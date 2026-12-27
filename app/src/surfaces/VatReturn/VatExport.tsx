/**
 * A07's primary action: the eCH-0217 file, and the cross-check that ships with it.
 *
 * THE SLOT WAS HELD OPEN FOR THIS, and it is now filled. `VatReturn.tsx` shipped with NO primary
 * action and said so on the journey strip, because `vat_export_ech0217` did not exist and a disabled
 * button in the accent slot advertises a capability by shape while withholding it. The verb landed,
 * so owner decision W3 applies as written: the export takes `.btn--primary`, the solid accent fill,
 * and "Als eingereicht markieren" stays `.btn--secondary` behind its confirm. That is the same law
 * `Periods.tsx` set, where the reversible `closeMonth` is primary and the irreversible `closeYear`
 * is not.
 *
 * NOTHING HERE TRANSMITS ANYTHING, and the copy never lets that be inferred. There is no ESTV
 * submission API. The button produces a file in the operator's downloads folder; step 4 of the
 * journey is a link to the portal where a person uploads it themselves. `transmits: false` is in the
 * engine's own payload for the same reason.
 *
 * THE ENGINE SENDS THE MARKUP, NOT BASE64. A08's `ExportAction` decodes base64 because it carries
 * PDF bytes; eCH-0217 is a UTF-8 XML document and `xml` is the string itself. The half of the
 * pattern that matters is reused verbatim: the Blob is saved under the ENGINE's `filename` with the
 * ENGINE's `contentType`, so the file the browser writes is the file the verb described.
 *
 * A SUCCESSFUL EXPORT GETS NO CONFIRMATION. The file arriving is the feedback, per DESIGN.md, and
 * `ExportAction` set the precedent. The tax cross-check is not a confirmation: eCH-0217 carries no
 * per-rate tax figure, so the ESTV recomputes from the declared turnovers, and where the books rounded
 * differently the gap is REAL and lands at the authority. It is the «Rundung» chip of the head card
 * (D272), never a box of its own.
 */
import { useCallback } from 'react';
import { Link } from 'react-router-dom';

import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { ExternalGlyph } from './glyphs';
import { exportRefusalOf, parseEch0217, type ExportRefusal, type TaxCrossCheck } from './model';

/** Hand the bytes to the browser under the engine's own filename, the way A08 already does. */
function save(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export interface VatExportState {
  working: boolean;
  /**
   * The verb answered with a file for the period on screen, in this session (D152: the journey line
   * moves on to step 4 and "Als eingereicht markieren" joins the header). Held per period, so another
   * period never takes it over, and cleared when a new run starts. It is never the strip's
   * "exportiert am": that tick stays on the engine's recorded evidence.
   */
  exported: boolean;
  refusal: ExportRefusal | null;
  crossCheck: TaxCrossCheck | null;
  run: () => Promise<void>;
  /** The figures changed since: the file handed over is no longer the return on screen. */
  forget: () => void;
}

export interface UseVatExportInput {
  workspaceId: string;
  periodStart: string;
  periodEnd: string;
  /** The export of THIS period, held outside its page (`VatReturn`): an answer that comes after the person went on still counts. */
  held: ExportRun;
  onHeld: (change: (current: ExportRun) => ExportRun) => void;
  /**
   * G22 (D127): called after the verb SUCCEEDED and the file was handed to the browser. The checklist
   * completes its export item through `checklist_item_complete`, which re-runs the export in the
   * engine and binds the return hash, so a click without a successful export can never flip it.
   */
  onExported?: () => void | Promise<void>;
}

/**
 * The read, the download and the outcome, in one place.
 *
 * A hook rather than one component because the button belongs in the header beside the period
 * picker, while the outcome needs the body's full measure to be readable: a refusal naming an ESTV
 * Ziffer and a next step does not belong squeezed under a right-aligned toolbar.
 */
/** What one export run left behind. */
interface ExportOutcome {
  exported: boolean;
  refusal: ExportRefusal | null;
  crossCheck: TaxCrossCheck | null;
}

/** The export of one period: whether a run is on its way, and what the last one left behind. */
export interface ExportRun {
  working: boolean;
  /** A figure changed while the run was on its way: whether its file holds the figure is unknown, so it does not count as exported. */
  overtaken: boolean;
  outcome: ExportOutcome | null;
}

export const NO_EXPORT: ExportRun = { working: false, overtaken: false, outcome: null };

export function useVatExport({ workspaceId, periodStart, periodEnd, held, onHeld, onExported }: UseVatExportInput): VatExportState {
  const client = useClient();

  const run = useCallback(async () => {
    // A new run forgets the last one first: a re-export that fails must not leave the journey on
    // step 4 beside its own refusal (critic F2).
    onHeld(() => ({ working: true, overtaken: false, outcome: null }));
    const settle = (next: ExportOutcome) =>
      onHeld((current) => ({ working: false, overtaken: false, outcome: current.overtaken && next.exported ? null : next }));
    const { body, status } = await client.call('vat_export_ech0217', {
      workspaceId,
      periodStart,
      periodEnd,
    });
    if (isErr(body)) {
      settle({ exported: false, refusal: exportRefusalOf(body, status), crossCheck: null });
      return;
    }
    const artifact = parseEch0217(body);
    if (artifact === null) {
      // A 200 whose shape this surface cannot read is a failure like any other: no file is written,
      // because writing a Blob out of a payload nobody could parse is how an empty return reaches
      // the ESTV.
      settle({ exported: false, refusal: { band: 'failed', code: '', codes: [], baseCurrency: null, configuredRates: null }, crossCheck: null });
      return;
    }
    save(artifact.filename, new Blob([artifact.xml], { type: artifact.contentType }));
    settle({ exported: true, refusal: null, crossCheck: artifact.crossCheck });
    // G22: only AFTER the verb succeeded and the file was handed over. The checklist re-verifies.
    if (onExported !== undefined) await onExported();
  }, [client, workspaceId, periodStart, periodEnd, onHeld, onExported]);

  const forget = useCallback(() => onHeld((current) => ({ ...current, overtaken: current.working, outcome: null })), [onHeld]);

  return {
    working: held.working,
    exported: held.outcome?.exported === true,
    refusal: held.outcome?.refusal ?? null,
    crossCheck: held.outcome?.crossCheck ?? null,
    run,
    forget,
  };
}

/**
 * The export: in words while it is the next act, in the filled ink (S17: the accent stays with what posts), and one icon
 * once the file was made (`again`). A filed period keeps it: the lock does not stop you fetching the file again.
 */
export function VatExportButton({ working, again = false, small = false, onRun }: { working: boolean; again?: boolean; small?: boolean; onRun: () => void }) {
  const t = useT();
  if (small) return <IconButton icon="download" name={t(again ? 'vat.return.export.again' : 'vat.return.export.action')} context="" disabled={working} onClick={onRun} />;
  return (
    <button type="button" className="btn vr-act vr-act--ink" disabled={working} onClick={onRun}>
      <VOCABULARY.download.glyph size={16} />
      {working ? t('vat.return.export.working') : t('vat.return.export.action')}
    </button>
  );
}

export interface VatExportOutcomeProps {
  refusal: ExportRefusal | null;
  /** Re-read the return, so `RefusalPanel` says the compute refusal once and authoritatively. */
  onReload: () => void;
  /** Open the drill-down on a Ziffer the refusal named. */
  onInvestigate: (code: string) => void;
  onRetry: () => void;
}

/**
 * Only a refusal lands in the body. The tax cross-check of a successful export is the «Rundung» chip
 * (D272), which opens its figures and their explanation in the side panel.
 */
export function VatExportOutcome({ refusal, onReload, onInvestigate, onRetry }: VatExportOutcomeProps) {
  if (refusal === null) return null;
  return <ExportRefusalPanel refusal={refusal} onReload={onReload} onInvestigate={onInvestigate} onRetry={onRetry} />;
}

function ExportRefusalPanel({
  refusal,
  onReload,
  onInvestigate,
  onRetry,
}: {
  refusal: ExportRefusal;
  onReload: () => void;
  onInvestigate: (code: string) => void;
  onRetry: () => void;
}) {
  const t = useT();
  const zifferList = refusal.codes.join(', ');

  const body =
    refusal.band === 'uid'
      ? t('vat.return.export.uid')
      : refusal.band === 'box280'
        ? t('vat.return.export.box280')
      : refusal.band === 'rateSplit'
        ? t('vat.return.export.rateSplit', { ziffern: zifferList })
        : refusal.band === 'recompute'
          ? t('vat.return.export.recompute')
          : refusal.band === 'failed'
            ? t('vat.return.export.failed')
            : refusal.code === 'unsupported_base_currency'
              ? t('vat.return.export.byHand.currency', { currency: refusal.baseCurrency ?? '' })
              : refusal.code === 'saldo_rates_exceed_form_lines'
                ? t('vat.return.export.byHand.saldoRates', { count: refusal.configuredRates ?? 0 })
                : t('vat.return.export.byHand.unmapped', { ziffern: zifferList });

  return (
    <div className="state-panel panel vr-export-refusal" role="alert">
      <h2 className="state-title">{t(`vat.return.export.title.${refusal.band}`)}</h2>
      <p className="state-body">{body}</p>
      {refusal.band === 'byHand' && <p className="state-body">{t('vat.return.export.byHand.remedy')}</p>}

      {refusal.band === 'uid' && (
        <Link className="btn btn--secondary btn--sm" to="/setup">
          {t('vat.return.export.uidCta')}
        </Link>
      )}
      {refusal.band === 'rateSplit' && refusal.codes.length > 0 && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => onInvestigate(refusal.codes[0] as string)}
        >
          {t('vat.return.export.rateSplitCta', { ziffer: refusal.codes[0] })}
        </button>
      )}
      {refusal.band === 'byHand' && (
        <a
          className="btn btn--secondary btn--sm"
          href={t('vat.return.journey.portalUrl')}
          target="_blank"
          rel="noreferrer noopener"
        >
          {t('vat.return.export.portalCta')}
          <ExternalGlyph className="vr-step-external" size={14} />
        </a>
      )}
      {refusal.band === 'recompute' && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onReload}>
          {t('vat.return.export.reloadCta')}
        </button>
      )}
      {refusal.band === 'failed' && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
          {t('vat.return.export.retryCta')}
        </button>
      )}
    </div>
  );
}
