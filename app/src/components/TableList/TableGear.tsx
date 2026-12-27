import { PageViewMenu } from '../PageViewMenu';

const NO_KEYS: readonly string[] = [];

/** The gear of a page that has no view choice but its lists' columns and widths. A page with a gear needs nothing. */
export function TableGear({ allHref = '/my-settings?area=tables' }: { allHref?: string }) {
  return <PageViewMenu keys={NO_KEYS} allHref={allHref} />;
}
