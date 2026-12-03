/**
 * Route entry for the Einkauf -> Rücksendungen surface (A55). Default export so the router wires
 * `/supplier-returns` in one line. Co-located CSS imported here so the styles load with the surface.
 * D236 slice E: the Einkauf tab strip on top, like every other Einkauf route (`withEinkaufNav`).
 */
import './SupplierReturns.css';
import { SupplierReturns } from './SupplierReturns';
import { withEinkaufNav } from '../../components/EinkaufNav';

export default withEinkaufNav(SupplierReturns);
export { SupplierReturns };
