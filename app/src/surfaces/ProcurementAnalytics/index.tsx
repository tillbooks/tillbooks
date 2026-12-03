/**
 * Route entry for Einkauf -> Auswertungen (I06). Default export so the router wires
 * `/procurement-analytics` in one line.
 */
import { ProcurementAnalytics } from './ProcurementAnalytics';
import { withEinkaufNav } from '../../components/EinkaufNav';

export default withEinkaufNav(ProcurementAnalytics);
export { ProcurementAnalytics };
