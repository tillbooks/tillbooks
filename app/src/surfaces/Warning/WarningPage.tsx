/**
 * O01 §2d, the owner's pick of 26.12.2026: THE WARNING ON A PAGE OF ITS OWN, for a person who set «Ein Klick auf die
 * Warnung» to «Eigene Seite» (`releases.warning_click` = `page`). Three answers, each a card: what is wrong, whether it
 * touches this company (the records, as rows that open), what to do (how the repair comes); and «Mehr dazu». The same
 * parts as the panel under the line (`components/WarningDetail.tsx`): nobody is named, no rule and no switch stands here.
 *
 * After the update the title reads «Behoben mit ...» and the card «Was tun» is gone: there is nothing left to click.
 */
import { NoWorkspaceState } from '../../components/states';
import { StatusSuccessGlyph } from '../../components/icons';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { useUpdateStore } from '../../components/UpdateNotice.store';
import { WarningActs, WarningMore, WarningRows, WarningTook, calmOpens, calmWords, warningTitle, warningTodo, warningTouch } from '../../components/WarningDetail';
import { useWarningSay } from '../../components/WarningLine';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n } from '../../i18n';
import './WarningPage.css';

export function WarningPage() {
  const { t } = useI18n();
  const workspaceId = useWorkspaceId();
  const { status } = useUpdateStore();
  const { say } = useWarningSay();
  const installed = status?.installed ?? '';

  if (workspaceId === null) return <NoWorkspaceState />;

  if (say.kind === 'warn') {
    const touch = warningTouch(t, say);
    const records = say.security ? null : (say.warning.records ?? null);
    return (
      <section className="surface" data-testid="warning-page" data-kind="warn">
        <SurfaceHeader title={warningTitle(t, say)} back={false} />
        <div className="warn-page">
          <section className="warn-card warn-page-c1">
            <div className="warn-h">{t('releases.warning.page.what')}</div>
            <p className="warn-what" data-testid="warning-what">{say.warning.sentence ?? say.warning.text}</p>
          </section>
          {touch === null && (records === null || records.length === 0) ? null : (
            <section className="warn-card warn-page-c1">
              <div className="warn-h">{t('releases.warning.page.me')}</div>
              {touch === null ? null : <p className="warn-todo" data-testid="warning-touch">{touch}</p>}
              {records === null ? null : <WarningRows records={records} />}
            </section>
          )}
          <div className="warn-page-c2">
            <section className="warn-card">
              <div className="warn-h">{t('releases.warning.page.todo')}</div>
              <p className="warn-todo" data-testid="warning-todo">{warningTodo(t, say)}</p>
              <WarningActs say={say} />
            </section>
            <section className="warn-card">
              <WarningMore installed={installed} about={say.warning.version} />
            </section>
          </div>
        </div>
      </section>
    );
  }

  if (say.kind === 'calm' && calmOpens(say) && say.repaired !== null) {
    const repaired = say.repaired;
    return (
      <section className="surface" data-testid="warning-page" data-kind="done">
        <SurfaceHeader title={calmWords(t, say)[0]} back={false} />
        <div className="warn-page">
          <section className="warn-card warn-page-c1">
            <div className="warn-h">{t('releases.warning.page.what')}</div>
            <p className="warn-what" data-testid="warning-what">{repaired.sentence}</p>
          </section>
          <section className="warn-card warn-page-c1">
            <div className="warn-h">{t('releases.warning.page.me')}</div>
            <WarningTook say={say} />
            {repaired.records === null ? null : <WarningRows records={repaired.records} after />}
          </section>
          <div className="warn-page-c2">
            <section className="warn-card">
              <WarningMore installed={installed} about={say.version} />
            </section>
          </div>
        </div>
      </section>
    );
  }

  const [title, rest] = say.kind === 'calm' ? calmWords(t, say) : [t('releases.warning.name'), t('releases.warning.noneKnown')];
  return (
    <section className="surface" data-testid="warning-page" data-kind="none">
      <SurfaceHeader title={title} back={false} />
      <p className="warn-took" role="status">
        <StatusSuccessGlyph className="warn-line-ok" size={16} />
        <span>{rest}</span>
      </p>
    </section>
  );
}

export default WarningPage;
