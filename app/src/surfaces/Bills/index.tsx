import { Bills } from './Bills';
import { KreditorenNav } from '../../components/KreditorenNav';

/** The route: the page with the links of the area, which «Nach Arbeit» draws in its head. */
export default function BillsRoute() {
  return <Bills nav={<KreditorenNav />} />;
}
export { Bills };
