/**
 * S6: one refusal shape, five causes.
 *
 * Defined once and used five times, so the product gives ONE answer to one kind of problem rather
 * than five improvised ones. Each says what is missing rather than what failed, and each ends in a
 * control: a refusal that leaves the operator with nothing to click is a dead end wearing an
 * explanation.
 *
 * THE FIFTH CAUSE IS NOT IN THE UX DESIGN. `abrechnung.ts` refuses an IST workspace outright with
 * `unsupported` / `ist_timing_not_implemented`, because handing an Ist filer the Soll figures would
 * be a wrong return that looks right, which is the worst outcome available on a page whose output a
 * human signs. The design's rows 3.1 and 3.2 assume Ist computes. It does not, and a surface that
 * treated the refusal as a generic error would tell the filer nothing they could act on.
 */
import { Link } from 'react-router-dom';

import { useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { WarnGlyph } from './glyphs';
import { rateLabel, type EnteredBox, type Refusal } from './model';
import { money, type Unit } from './money';

/**
 * EVERY REFUSAL REPLACES THE TABLE, and the design expected two of them to sit above surviving
 * figures. They cannot: `computeVatReturn` returns the refusal INSTEAD of a payload in all five
 * cases, so on a refused read there are no figures to leave on screen. Stated here rather than
 * faked with a blank table.
 *
 * THE REFUSAL DOES NOT ALWAYS COME FROM THE RETURN READ. `listVatPeriods` shares the
 * `needs_vat_config` and `permission_denied` gates and runs first, so on an unconfigured or
 * unreadable workspace it is the PERIOD list that refuses and the return read never runs. This panel
 * is the same panel either way, deliberately: the operator is being told one thing, and which of two
 * reads discovered it is not a fact they can act on.
 */
export function RefusalPanel({ refusal, currency, onRemoveEntered, alone = false }: { refusal: Refusal; currency: Unit; /** No period, so no head card above: the refusal takes its place. */ alone?: boolean; onRemoveEntered?: (entry: EnteredBox) => void }) {
  const t = useT();

  // US-A07.17: the way out is the figure itself, not the settings.
  if (refusal.kind === 'boxNotOnForm') {
    return (
      <div className="state-panel panel vr-refusal" role="note">
        <h2 className="state-title">{t('vat.return.refusal.title.boxNotOnForm')}</h2>
        <p className="state-body">{t('vat.return.box.notOnForm')}</p>
        <ul className="vr-refusal-boxes">
          {(refusal.entered ?? []).map((e) => (
            <li key={e.id}>
              <span className="vr-estv-code">{e.code}</span>
              <span className="vr-entered-text" title={e.note}>{e.note}</span>
              <span className="t-money">{money(e.amountMinor, currency)}</span>
              {onRemoveEntered !== undefined && <IconButton icon="remove" small name={t('vat.return.box.remove')} context={e.note} onClick={() => onRemoveEntered(e)} />}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (refusal.kind === 'permissionDenied') {
    return (
      <div className="state-panel panel" role="note">
        <h2 className="state-title">{t('vat.return.refusal.deniedTitle')}</h2>
        <p className="state-body">{t('vat.return.refusal.denied')}</p>
      </div>
    );
  }

  // MWST is not set up: the head card itself says so, with the one act that helps (the page approved on 12.12.2026).
  if (refusal.kind === 'needsConfig' && alone) {
    return (
      <div className="vr-card" role="note">
        <div className="vr-card-head">
          <h2 className="vr-head-period">{t('vat.return.title')}</h2>
          <span className="vr-state">
            <WarnGlyph className="vr-chip-glyph" />
            {t('vat.return.refusal.title.needsConfig')}
          </span>
        </div>
        <div className="vr-amount-row">
          <p className="vr-head-method">{t('vat.return.needsConfigShort')}</p>
          <Link className="btn vr-act vr-act--ink vr-act--own" to="/vat">
            <VOCABULARY.settings.glyph size={16} />
            {t('vat.return.needsConfigCta')}
          </Link>
        </div>
      </div>
    );
  }

  const body =
    refusal.kind === 'needsConfig'
      ? t('vat.return.needsConfig')
      : refusal.kind === 'saldoSplit'
        ? t('vat.return.saldoSplitRequired', { count: refusal.rates.length })
        : refusal.kind === 'saldoRateNotValidForPeriod'
          ? t('vat.return.saldoRateNotValid', {
              rate: refusal.rateBp === null ? '' : rateLabel(refusal.rateBp),
            })
          : t('vat.return.istNotImplemented');

  const ctaLabel =
    refusal.kind === 'needsConfig' ? t('vat.return.needsConfigCta') : t('vat.return.checkVatSettingsCta');

  return (
    <div className="state-panel panel vr-refusal" role="note">
      <h2 className="state-title">{t(`vat.return.refusal.title.${refusal.kind}`)}</h2>
      <p className="state-body">{body}</p>
      {/* The Ist refusal's citation lives in the STRUCTURED field, never inline in the sentence
          (G17 §4b / corpus-critic F8), matching the two election-surface renders of the same key.
          A SIBLING of the message paragraph, not a child (re-critic R1): the browser flow's
          `flat(.state-body textContent) === M.istNotImplemented` comparison reads the paragraph as
          the message alone, and the structured field is structurally separate copy anyway. */}
      {refusal.kind === 'istTiming' && (
        <p className="vr-refusal-cite">
          <cite className="vat-binding-cite">{t('vat.return.istNotImplementedCite')}</cite>
        </p>
      )}
      {refusal.kind === 'saldoSplit' && refusal.rates.length > 0 && (
        <ul className="vr-refusal-rates">
          {refusal.rates.map((r) => (
            <li key={r.position}>
              {t('vat.return.saldoRateRow', { position: r.position, rate: rateLabel(r.rateBp) })}
            </li>
          ))}
        </ul>
      )}
      <Link className="btn btn--secondary btn--sm" to="/vat">
        {ctaLabel}
      </Link>
    </div>
  );
}
