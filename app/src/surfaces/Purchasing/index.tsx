/** Public entry point for the D02 Einkauf surface, wired at `/purchasing` in `router.tsx`. */
import { Purchasing } from './Purchasing';
import { withEinkaufNav } from '../../components/EinkaufNav';
export { Purchasing };
export default withEinkaufNav(Purchasing);
